# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright"]
# ///
"""Run against the Laravel Rust preview. Set LIVE_ARTICLE=1 to also read samwho.dev."""

import os
import shutil
import tempfile
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

URL = os.getenv("READER_URL", "http://localhost:8766/")
LINK = "https://example.org/story"
TEXT = "Reading a good book is a wonderful way to spend the evening. I like to sit beside the window and watch the sun go down."
HTML = f"""<html><title>An afternoon walk</title><link rel="apple-touch-icon" href="/touch.png"><body>
<nav>Unrelated menu</nav><article><script>document.body.replaceChildren()</script>
<p>{TEXT}</p>
<p>The sun is setting, and the sky is full of colour. The first stars are starting to appear in the darkness.</p></article></body></html>"""


def check(browser, profile):
    errors = []
    visits = []
    ranges = []
    preferences = {}

    def launch(offline):
        ctx = browser.launch_persistent_context(
            profile,
            executable_path=shutil.which("chromium"),
            args=[
                "--disable-dev-shm-usage",
                "--mute-audio",
                *(
                    [
                        "--enable-unsafe-webgpu",
                        "--enable-features=Vulkan",
                        "--use-angle=vulkan",
                        "--disable-vulkan-surface",
                    ]
                    if os.getenv("READER_GPU")
                    else ["--disable-gpu"]
                ),
            ],
            viewport={"width": 375, "height": 812},
            color_scheme="dark",
            locale="en-US",
        )
        ctx.set_offline(offline)
        page = ctx.pages[0]
        page.set_default_timeout(30000 if os.getenv("READER_GPU") else 180000)
        page.on("pageerror", lambda err: errors.append(str(err)))

        def record(request):
            visits.append((request.method, request.url))
            if request.url.startswith("https://huggingface.co/"):
                ranges.append(
                    (
                        request.url,
                        request.headers.get("range"),
                        request.headers.get("referer"),
                    )
                )

        ctx.on("request", record)
        # Record even a transient reveal on a cached reload.
        page.add_init_script("""window.sawSetup = window.sawDownload = window.sawPrompt = false;
            new MutationObserver(records => {
                if (records.some(r => r.target.id === 'setup' && !r.target.hidden))
                    window.sawSetup = true;
                if (records.some(r => r.target.id === 'download-prompt' && !r.target.hidden))
                    window.sawPrompt = true;
                if (records.some(r => r.target.id === 'progress' && !r.target.hidden))
                    window.sawDownload = true;
            }).observe(document, {subtree:true, attributeFilter:['hidden']});
        """)
        if offline:
            # Test the real playback clock and alignment result without
            # requiring user-visible diagnostics.
            page.add_init_script("""
                window.aligned = 0;
                window.actions = {};
                const session = navigator.mediaSession;
                const register = session.setActionHandler.bind(session);
                session.setActionHandler = (name, handler) => {
                    register(name, handler);
                    window.actions[name] = handler;
                };
                window.failFinalEncode = true;
                window.Worker = class extends Worker {
                    postMessage(data, ...args) {
                        if (data.last && data.blob && window.failFinalEncode) {
                            window.failFinalEncode = false;
                            this.dispatchEvent(new MessageEvent('message', {data: {error: 'Test failure'}}));
                            return;
                        }
                        super.postMessage(data, ...args);
                    }
                    constructor(url, options) {
                        super(url, options);
                        if (String(url).endsWith('/speech.js')) {
                            this.addEventListener('message', ({data}) => {
                                if (data.wordTimestamps?.length) window.aligned++;
                            });
                        }
                    }
                };
                window.Audio = class extends Audio {
                    constructor() { super(); window.audio = this; }
                };
            """)
            assert page.goto(URL).from_service_worker
        else:
            # Stop the first download until we have measured the locked form.
            page.add_init_script("""
                const originalFetch = window.fetch;
                const gate = new Promise(resolve => window.resumeDownload = resolve);
                window.fetch = async (...args) => {
                    if (String(args[0]).includes('?install=') || String(args[0]).startsWith('https://huggingface.co/')) {
                        window.requestedInstall = true;
                        await gate;
                        if (window.holdModel && String(args[0]).includes(window.holdModel)) {
                            if (++window.modelRequests > 4) {
                                window.blocked = (window.blocked || 0) + 1;
                                await new Promise(() => {});
                            }
                        }
                        if (window.failNextFile) {
                            window.failNextFile = false;
                            throw new TypeError('Simulated interruption');
                        }
                    }
                    return originalFetch(...args);
                };
            """)
            page.goto(URL)
        assert page.input_value("#url") == page.input_value("#source") == ""
        assert page.text_content("#copy") == ""
        assert not page.input_value("#file") and page.is_hidden("#clear-file")
        return ctx, page

    fields = ("#url", "#file", "#source", "#voice select", "#submit button")

    def wait_ready(page, *, cached=False):
        page.wait_for_function(
            '!document.querySelector("#url").disabled || !document.querySelector("#retry").hidden',
            timeout=300000,
        )
        assert page.is_hidden("#setup"), page.inner_text("#status")
        assert page.is_hidden("#download-prompt")
        assert not page.text_content("#status")
        assert all(page.is_enabled(selector) for selector in fields)
        if cached:
            assert not page.evaluate("window.sawSetup || window.sawPrompt")
        assert page.input_value("#voice select") == preferences.get("read.voice", "Miles")
        picker = page.locator("#voice select")
        assert picker.locator("option").count() == 107
        assert picker.locator("optgroup").count() == 15
        for name, label in [
            ("Reuben", "British English · Male"),
            ("Maeve", "British English · Female"),
            ("Delia", "American English · Female"),
            ("Miles", "American English · Male"),
            ("Coralie", "French · Female"),
            ("Anton", "German · Male"),
            ("Alba", "Spanish (Spain) · Female"),
            ("Aldo", "Spanish (Mexico) · Male"),
            ("Davi", "Brazilian Portuguese · Male"),
            ("Old Mortlake", "Characters"),
        ]:
            assert (
                picker.locator(
                    f'optgroup[label="{label}"] option[value="{name}"]'
                ).count()
                == 1
            )
        assert not page.is_visible("#progress")
        assert not page.locator("#home h1, #home .note").count()
        button = page.locator("#submit").bounding_box()
        voice = page.locator("#voice").bounding_box()
        assert abs(button["y"] - voice["y"]) < 1 and voice["x"] < button["x"]
        assert (
            abs(
                voice["x"] + button["x"] + button["width"] - page.viewport_size["width"]
            )
            < 2
        )
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")

    def check_disclosure(page, *, pdf=False):
        message = page.locator("#download-message")
        assert "Hugging Face" in message.inner_text() and "https://" not in message.inner_text()
        expected = (
            {"PP-DocLayoutV3": "PaddlePaddle/PP-DocLayoutV3_onnx"}
            if pdf else {
                "Phonon 40M Multilingual": "blixt/phonon-40m-webgpu",
                "Phonon Voices": "gradium/phonon-voices",
            }
        )
        links = message.get_by_role("link")
        assert links.count() == len(expected)
        for name, repo in expected.items():
            link = message.get_by_role("link", name=name, exact=True)
            assert link.get_attribute("href") == "https://huggingface.co/" + repo
            assert link.get_attribute("target") == "_blank"

    def choose(page, name):
        page.select_option("#voice select", name)
        preferences["read.voice"] = name
        page.wait_for_function("!document.querySelector('#submit').disabled")
        return page.input_value("#voice select")

    def share(page, fields):
        # Submit the installed app's actual manifest fields as a navigation.
        with page.expect_navigation() as navigation:
            page.evaluate("""async fields => {
                const manifest = await (await fetch('./manifest.webmanifest')).json();
                const { action, method, enctype, params } = manifest.share_target;
                const form = document.createElement('form');
                Object.assign(form, { action, method, enctype });
                for (const [name, value] of Object.entries(fields)) {
                    const field = document.createElement('textarea');
                    field.name = params[name];
                    field.value = value;
                    form.append(field);
                }
                document.body.append(form);
                form.submit();
            }""", fields)
        assert navigation.value.from_service_worker
        page.locator("#reader").wait_for()
        assert page.url == URL

    def check_storage(page):
        assert page.evaluate(
            "async () => (await indexedDB.databases()).length === 0 && !sessionStorage.length"
        )
        assert page.evaluate("Object.fromEntries(Object.entries(localStorage))") == preferences
        keys = page.evaluate(
            "async () => (await Promise.all((await caches.keys()).map(async n => (await (await caches.open(n)).keys()).map(r => r.url)))).flat()"
        )
        assert all(
            k.startswith(URL) and "?" not in k and k != URL + "article" for k in keys
        )
        for asset in [
            "article_bg.wasm",
            "phonon-cpu-simd.wasm",
            "phonon-40m-multilingual.int8.bin",
            "phonon-40m-multilingual.tokenizer.5.0.0.json",
        ]:
            assert any(k.endswith("/" + asset) for k in keys), asset

    ctx, page = launch(False)
    try:
        # Probe the server directly: an installed worker can mask a rejected Host.
        if urlparse(URL).hostname in ("127.0.0.1", "localhost"):
            for host in ("127.0.0.1", "localhost"):
                base = URL.replace(urlparse(URL).hostname, host, 1)
                for path in ("", "sw.js", "vendor/packs.json"):
                    response = ctx.request.get(base + path)
                    assert response.ok, (response.url, response.status)
        page.locator("#download").wait_for(timeout=15000)
        assert page.is_visible("#intro")
        assert page.is_visible("#input")
        assert page.evaluate("""() =>
            getComputedStyle(document.querySelector('#intro')).fontSize ===
            getComputedStyle(document.querySelector('#download-prompt p')).fontSize
        """)
        assert not any("/vendor/extractor/" in url for _, url in visits)
        assert all(page.is_disabled(selector) for selector in fields)
        assert page.is_hidden("#setup")
        assert not page.evaluate("!!window.requestedInstall")
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        assert not any("?install=" in url for _, url in visits) and not ranges
        check_disclosure(page)
        prompt = page.inner_text("#download")
        assert "PDF" not in page.inner_text("#download-prompt")
        assert page.is_hidden("#cancel-download")
        page.locator("#download button").press("Enter")
        page.locator("#progress").wait_for()
        assert page.is_visible("#intro")
        check_disclosure(page)
        assert page.is_visible("#download-message") and page.is_hidden("#download")
        assert page.is_visible(".download-panel #progress")
        assert page.evaluate("window.sawSetup")
        assert all(page.is_disabled(selector) for selector in fields)
        before = [page.locator(selector).bounding_box() for selector in fields]
        logo = page.locator(".logo").bounding_box()
        bar = page.locator("#progress").bounding_box()
        assert logo["y"] + logo["height"] <= bar["y"] < before[0]["y"]
        page.evaluate("document.querySelector('#input').requestSubmit()")
        assert not page.text_content("#error")
        assert page.is_hidden("#stage")
        assert page.get_by_role("progressbar", name="speech model download").count() == 1
        assert "MB" in page.inner_text("#amount")
        assert "%" not in page.inner_text("#setup")
        page.wait_for_function(
            "document.querySelector('#estimate').textContent.includes('No data')"
        )
        assert not page.is_visible("#setup .spinner")
        # Stop after four checkpoints, with four other requests in flight.
        initial = page.locator("#progress").evaluate("el => el.max")
        assert prompt == f"Download ({initial / 1e6:.1f} MB)"
        print("Speech model download waits for consent with the intro and disabled form visible.")
        model, saved = page.evaluate("""async () => {
            const {packs:{phonon}} = await (await fetch('./vendor/packs.json')).json();
            const hash = phonon.files.find(([path])=>path.endsWith('.int8.bin'))[2];
            window.holdModel = phonon.remote[hash];
            window.modelRequests = 0;
            window.resumeDownload();
            const remaining = phonon.chunks[hash].slice(4).reduce((n,[size])=>n+size,0);
            return [holdModel, document.querySelector('#progress').max - remaining];
        }""")
        page.wait_for_function("window.blocked === 4", timeout=90000)
        assert model.startswith("https://huggingface.co/")
        completed = {r for u, r, _ in ranges if u == model}
        assert len(completed) == 4 and None not in completed
        ranges.clear()
        ctx.close()
        ctx, page = launch(False)
        page.locator("#download").wait_for(timeout=15000)
        assert page.inner_text("#download") == f"Download ({(initial - saved) / 1e6:.1f} MB)"
        assert not page.evaluate("!!window.requestedInstall")
        page.click("#download")
        page.wait_for_function("document.querySelector('#progress').value > 0")
        assert page.locator("#progress").evaluate("el => el.value") == saved
        assert page.locator("#progress").evaluate("el => el.max") == initial
        # A transient failure of a single part must recover without manual Retry.
        page.evaluate("window.failNextFile = true; window.resumeDownload()")
        wait_ready(page)
        fetched = {r for u, r, _ in ranges if u == model}
        assert fetched and not completed.intersection(fetched)
        assert all(not referer for _, _, referer in ranges)
        assert not page.evaluate(
            "async()=> (await caches.keys()).some(k=>k.startsWith('read-parts-'))"
        )
        print(
            "Interrupted Phonon download resumes after browser restart without refetching saved parts."
        )
        ready = [page.locator(selector).bounding_box() for selector in fields]
        page.reload()
        page.evaluate("window.resumeDownload()")
        wait_ready(page, cached=True)
        assert ready == [page.locator(selector).bounding_box() for selector in fields]
        print("Locked form, stable layout and no download prompt or progress on cached reload OK.")
        check_storage(page)

        # A hard refresh bypasses even an installed worker. Hold its reply so
        # we can see the reconnect step, then let the real worker claim the tab.
        prior = len(visits)
        session = ctx.new_cdp_session(page)
        page.add_init_script("""
            const post = ServiceWorker.prototype.postMessage;
            ServiceWorker.prototype.postMessage = function (...args) {
                if (args[0] !== 'claim-reader') return post.apply(this, args);
                window.connectReader = () => post.apply(this, args);
            };
        """)
        with page.expect_event("load"):
            session.send("Page.reload", {"ignoreCache": True})
        page.wait_for_function("!!window.connectReader", timeout=5000)
        page.locator("#setup .spinner").wait_for(timeout=5000)
        assert "Connecting" in page.inner_text("#status")
        assert not page.evaluate("navigator.serviceWorker.controller")
        assert all(page.is_disabled(selector) for selector in fields)
        page.evaluate("window.connectReader()")
        wait_ready(page)
        assert page.evaluate(
            "!!navigator.serviceWorker.controller && !window.sawDownload"
        )
        assert not any("?install=" in url for _, url in visits[prior:])
        session.detach()
        page.evaluate("window.resumeDownload()")
        print("Hard refresh: reconnects to cached models without downloading OK.")

        # A resumed install must use just the missing bytes for progress and ETA.
        missing = page.evaluate("""async () => {
            const packs = await (await fetch('./vendor/packs.json')).json();
            const cache = await caches.open('read-pack-' + packs.packs.runtime.key);
            const [path, size] = packs.packs.runtime.files.find(([p]) => p.endsWith('/phonon.js'));
            await cache.delete(new URL(path, location.href));
            return size;
        }""")
        page.reload()
        page.click("#download")
        page.locator("#progress").wait_for()
        assert page.locator("#progress").evaluate("el => el.max") == missing
        page.evaluate("window.failNextFile = true; window.resumeDownload()")
        page.locator("#retry").wait_for()
        assert "speech model" in page.inner_text("#status")
        assert all(page.is_disabled(selector) for selector in fields)
        assert page.is_hidden("#progress")
        page.click("#retry")
        wait_ready(page)
        check_storage(page)
        print("Interrupted download reports the failed step and resumes on Retry.")

        prior = len(visits)
        for name in [
            "Tilly",
            "Old Mortlake",
            "Delia",
            "Miles",
            "Reuben",
        ]:
            assert choose(page, name) == name
        assert not any("?install=" in u for _, u in visits[prior:])
        print("Phonon voices share one model and switch without extra downloads.")
        page.route(
            "https://example.org/touch.png",
            lambda route: route.fulfill(
                path=Path("public/icon-180.png"),
                headers={"Access-Control-Allow-Origin": "*", "Content-Type": "image/png"},
            ),
        )
        page.route(
            LINK,
            lambda route: route.fulfill(
                body=HTML,
                headers={
                    "Access-Control-Allow-Origin": "*",
                    "Content-Type": "text/html",
                },
            ),
        )
        page.click("#submit")
        assert "URL" in page.inner_text("#error")
        page.fill("#url", LINK)
        page.fill("#source", "Another story.")
        page.click("#submit")
        assert "Choose one" in page.inner_text("#error")
        page.fill("#source", "")
        with page.expect_file_chooser() as picker:
            page.click("#choose-file")
        picker.value.set_files(
            {"name": "walk.html", "mimeType": "text/html", "buffer": HTML.encode()}
        )
        assert page.inner_text("#file-name") == "walk.html"
        page.click("#submit")
        assert "Choose one" in page.inner_text("#error")
        page.click("#clear-file")
        assert not page.input_value("#file") and page.is_hidden("#error")
        page.press("#url", "Enter")
        page.locator("#reader").wait_for()
        assert page.evaluate("""() =>
            document.activeElement.matches('article') &&
            getComputedStyle(document.activeElement).outlineStyle === 'none'
        """)
        page.keyboard.press("Tab")
        assert page.evaluate("""() =>
            document.activeElement.matches(':focus-visible') &&
            getComputedStyle(document.activeElement).outlineStyle !== 'none'
        """)
        assert page.text_content("#title") == "An afternoon walk"
        assert TEXT in page.inner_text("#copy")
        assert "Unrelated menu" not in page.inner_text("#copy")
        page.locator("#generation-line").wait_for()
        assert not page.inner_text("#position")
        page.click("#back")
        assert not page.input_value("#url") and not page.text_content("#copy")
        assert page.url == URL
        check_storage(page)
        assert not any(method == "POST" for method, _ in visits)
        print("Browser-side HTML extraction OK.")

        assert not any("/vendor/pdf/" in path for _, path in visits)
        pdf_page = ctx.new_page()
        pdf_page.set_content(f"""<style>body {{ margin: 70px; font: 16px/1.4 serif; }}</style>
            <h1>An afternoon walk</h1><p>{TEXT}</p>
            <p>The sun is setting, and the sky is full of colour. The first stars are
            starting to appear in the darkness.</p>""")
        pdf = pdf_page.pdf()
        pdf_page.close()
        # A local PDF can be declined without losing the file or locking the form.
        page.set_input_files(
            "#file", {"name": "walk.pdf", "mimeType": "application/pdf", "buffer": pdf}
        )
        page.click("#submit")
        page.locator("#cancel-download").wait_for(timeout=5000)
        assert "PDF" in page.inner_text("#download-message")
        assert page.is_hidden("#setup")
        assert page.evaluate("document.activeElement.id === 'download-message'")
        page.click("#cancel-download")
        page.wait_for_function("!document.querySelector('#submit').disabled")
        assert page.input_value("#file").endswith("walk.pdf")
        assert page.is_enabled("#file") and not page.text_content("#error")
        page.click("#clear-file")
        pdf_url = "https://example.org/document"
        page.route(
            pdf_url,
            lambda route: route.fulfill(
                body=pdf,
                content_type="application/octet-stream",
                headers={"Access-Control-Allow-Origin": "*"},
            ),
        )
        # Wait for all four workers to ask for more work before interrupting.
        # The initial range probe finishes before the parallel requests start,
        # so the fifth request alone doesn't imply four saved checkpoints.
        page.evaluate("""() => {
            const fetch = window.fetch;
            window.pdfRanges = [];
            window.blockedPdf = 0;
            const failure = new Promise(resolve => window.interruptPdf = resolve);
            const gate = new Promise(resolve => window.resumePdf = resolve);
            window.fetch = async (url, options) => {
                if (String(url).startsWith('https://huggingface.co/PaddlePaddle/')) {
                    if (window.retryPdf) await gate;
                    else if (pdfRanges.length >= 4) {
                        window.blockedPdf++;
                        await failure;
                        throw new TypeError('Interrupted PDF download');
                    }
                    pdfRanges.push(options.headers.Range);
                }
                return fetch(url, options);
            };
        }""")
        page.fill("#url", pdf_url)
        page.click("#submit")
        page.locator("#cancel-download").wait_for(timeout=5000)
        assert "PDF" in page.inner_text("#download-message")
        assert page.is_hidden("#setup") and page.is_hidden("#reader")
        assert page.evaluate("!pdfRanges.length && document.documentElement.scrollWidth <= innerWidth")
        assert not any("/vendor/pdf/" in path for _, path in visits)
        check_disclosure(page, pdf=True)
        pdf_size = page.inner_text("#download")
        page.locator("#download button").press("Enter")
        page.locator("#progress").wait_for()
        assert page.is_visible("#download-message") and page.is_hidden("#download")
        check_disclosure(page, pdf=True)
        assert page.is_visible(".download-panel #progress")
        total = page.locator("#progress").evaluate("el => el.max")
        assert pdf_size == f"Download ({total / 1e6:.1f} MB)"
        assert page.is_hidden("#stage")
        assert page.get_by_role("progressbar", name="PDF tools download").count() == 1
        assert "%" not in page.inner_text("#setup")
        page.wait_for_function("window.blockedPdf === 4", timeout=90000)
        page.evaluate("window.interruptPdf()")
        page.locator("#retry").wait_for()
        assert page.is_hidden("#progress")
        assert page.is_visible("#download-message") and page.is_hidden("#download")
        page.evaluate("window.retryPdf = true")
        page.click("#retry")
        page.locator("#progress").wait_for()
        assert page.locator("#progress").evaluate("el => el.max") == total
        assert 0 < page.locator("#progress").evaluate("el => el.value") < total
        assert "MB" in page.inner_text("#amount")
        page.evaluate("window.resumePdf()")
        page.locator("#reader:visible, #error:visible").wait_for(timeout=90000)
        assert visits.count(("GET", pdf_url)) == 1, "PDF was fetched again on resume"
        assert page.evaluate("new Set(pdfRanges).size === pdfRanges.length")
        assert page.is_hidden("#progress")
        assert page.is_visible("#reader"), page.inner_text("#error")
        assert TEXT in page.inner_text("#copy")
        assert any(
            u.startswith("https://huggingface.co/PaddlePaddle/") and r and not ref
            for u, r, ref in ranges
        )
        assert not any(method == "POST" for method, _ in visits)
        page.click("#back")
        check_storage(page)
        print("Extensionless PDF, on-demand layout model and local text extraction OK.")

        ctx.set_offline(True)
        page.set_input_files(
            "#file", {"name": "invalid.pdf", "mimeType": "application/pdf", "buffer": b"not a PDF"}
        )
        page.click("#submit")
        page.locator("#error").wait_for()
        assert "HTML or PDF" in page.inner_text("#error")
        assert page.evaluate("document.activeElement.id") == "file"
        for name, mime, data in [
            ("walk.html", "text/html", HTML.encode()),
            ("walk.pdf", "application/pdf", pdf),
        ]:
            page.set_input_files("#file", {"name": name, "mimeType": mime, "buffer": data})
            page.click("#submit")
            page.locator("#reader:visible, #error:visible").wait_for()
            assert page.is_visible("#reader"), page.inner_text("#error")
            assert TEXT in page.inner_text("#copy")
            page.click("#back")
            assert not page.input_value("#file") and page.is_hidden("#clear-file")
        ctx.set_offline(False)
        check_storage(page)
        print("Local HTML and PDF files reach audio generation offline.")

        endpoint = URL + "article"
        origin = URL.rstrip("/")
        invalid = {"url": "http://127.0.0.1/"}
        for headers, status in [
            ({"Origin": "https://unrelated.example"}, 403),
            ({"Origin": origin, "Sec-Fetch-Site": "same-site"}, 403),
            ({"Origin": origin}, 422),
        ]:
            response = page.request.post(endpoint, data=invalid, headers=headers)
            assert response.status == status, (status, response.status)
            assert "no-store" in response.headers["cache-control"]
            assert "access-control-allow-origin" not in response.headers
        print("Server rejects cross-origin and private URLs.")

        if os.getenv("LIVE_ARTICLE"):
            link = "https://samwho.dev/memory-allocation"
            page.fill("#url", "samwho.dev/memory-allocation#section")
            def is_artwork(response):
                return response.url == endpoint and response.request.post_data_json.get("icon")

            with page.expect_response(endpoint) as pending, page.expect_response(is_artwork) as artwork:
                page.click("#submit")
            response = pending.value
            assert response.request.post_data_json == {"url": link}
            assert response.ok, (response.status, response.text()[:80])
            assert "no-store" in response.headers["cache-control"]
            page.locator("#reader").wait_for()
            assert page.text_content("#title") == "Memory Allocation"
            assert "One thing that all software" in page.inner_text("#copy")
            assert artwork.value.request.post_data_json["url"].startswith("https://samwho.dev/apple-touch-icon.png")
            assert artwork.value.ok and artwork.value.headers["x-article-type"] == "image/png"
            assert "no-store" in artwork.value.headers["cache-control"]
            assert visits.count(("POST", endpoint)) == 2
            page.click("#back")
            check_storage(page)
            print(
                "Real browser CORS failure → streaming relay → local extraction → reader OK."
            )

        # Run the actual bookmarklet against an article. Simulate a browser
        # refusing autoplay, then require a real click to resume the same clip.
        page.goto(URL)
        assert page.get_attribute("#shortcut", "href") == (
            "https://www.icloud.com/shortcuts/e6dbaf5b4fa54ee8af8f61d21e263851"
        )
        assert page.locator("#bookmark").evaluate("a => a.draggable")
        bookmark = page.get_attribute("#bookmark", "href")
        assert bookmark.startswith("javascript:")
        page.evaluate("() => { navigator.clipboard.writeText = async value => { window.copied = value } }")
        page.click("#copy-bookmark")
        assert page.evaluate("window.copied") == bookmark
        page.evaluate("() => { navigator.clipboard.writeText = async () => { throw new Error('Blocked') } }")
        page.click("#bookmark")
        assert page.url == URL and page.is_visible("#bookmark-code")
        assert page.inner_text("#bookmark-code") == bookmark
        page.add_init_script("""
            // Measure the first passage from the PCM sent to the encoder,
            // independently of the player's progress, highlights and media clock.
            window.Worker = class extends Worker {
                postMessage(data, ...args) {
                    if (data.blob && !data.last && !window.secondPassage)
                        window.secondPassage = (data.blob.size - 44) / (24000 * 2);
                    super.postMessage(data, ...args);
                }
            };
            window.Audio = class extends Audio {
                constructor() {
                    super();
                    window.clip = this;
                    // Reproduce a running audio clock with delayed startup signals.
                    for (const name of ['playing', 'timeupdate', 'seeked']) {
                        this.addEventListener(name, event => {
                            if (this.delayStart) event.stopImmediatePropagation();
                        });
                    }
                }
                play() {
                    // Block autoplay, but leave native seek, clock and metadata intact.
                    if (!this.attempted || !navigator.userActivation.isActive) {
                        this.attempted = true;
                        return Promise.reject(new DOMException("Tap required", "NotAllowedError"));
                    }
                    this.startTime = this.currentTime;
                    this.startedMuted = this.muted;
                    const started = super.play();
                    const sample = () => {
                        if (this.paused) return;
                        if (!this.muted && !this.seeking && this.currentTime > 0)
                            this.firstAudible ??= this.currentTime;
                        else requestAnimationFrame(sample);
                    };
                    requestAnimationFrame(sample);
                    return this.delayStart ? started.then(() => new Promise(resolve => {
                        this.releaseStart = resolve;
                    })) : started;
                }
            };
        """)
        page.goto(LINK)
        page.evaluate("bookmark => { location.href = bookmark; }", bookmark)
        page.locator("#reader").wait_for()
        assert page.url == URL
        assert page.inner_text("#title") == "An afternoon walk"
        page.wait_for_function("clip.attempted && clip.paused")
        page.wait_for_selector('#save[href]')
        assert not page.inner_text("#playing")
        assert page.get_attribute("#play", "aria-label") == "Play"
        page.wait_for_function("navigator.mediaSession.metadata?.artwork[0].src.startsWith('data:image/png')")
        assert page.evaluate("navigator.mediaSession.metadata.artwork[0].sizes") == "512x512"
        assert page.evaluate("navigator.mediaSession.metadata.artist") == "example.org"
        assert page.is_hidden("#generation-line")
        src = page.evaluate("clip.src")
        original_size = page.viewport_size
        page.set_viewport_size({"width": 360, "height": 430})
        play_y = page.locator("#play").bounding_box()["y"]
        page.evaluate("""() => {
            clip.delayStart = true;
            const seek = document.querySelector('#seek');
            seek.valueAsNumber = Number(seek.max) / 2;
            seek.dispatchEvent(new Event('input'));
            seek.dispatchEvent(new Event('change'));
        }""")
        # The decoder stays untouched while scrubbing. On the tap it must
        # already have the selected time when unmuted playback is requested.
        assert page.evaluate("clip.paused && clip.currentTime === 0")
        page.click("#play")
        assert page.evaluate("!clip.startedMuted && Math.abs(clip.startTime - secondPassage) < 0.1")
        page.wait_for_function("!clip.paused && clip.currentTime > 0")
        assert page.get_attribute("#play", "aria-label") == "Pause"
        page.wait_for_selector('[data-index="1"] .spoken', timeout=3000)
        page.wait_for_function("scrollY > 0 && !!clip.releaseStart", timeout=3000)
        page.wait_for_function("clip.firstAudible > 0", timeout=3000)
        actual, target = page.evaluate("[clip.firstAudible, secondPassage]")
        assert target <= actual < target + 0.5, (actual, target)
        page.wait_for_function("!clip.muted && clip.currentTime > clip.firstAudible + 0.1", timeout=3000)
        assert page.evaluate("clip.src") == src
        assert page.locator("#play").bounding_box()["y"] == play_y
        page.click("#play")
        assert page.evaluate("clip.paused")
        page.evaluate("clip.delayStart = false; clip.releaseStart(); scrollTo(0, 0)")
        assert page.get_attribute("#play", "aria-label") == "Play"
        page.click("#play")
        page.wait_for_function("scrollY > 0 && document.querySelector('.spoken')", timeout=3000)
        assert page.get_attribute("#play", "aria-label") == "Pause"
        page.set_viewport_size(original_size)

        page.reload()
        wait_ready(page, cached=True)
        assert not page.input_value("#url") and page.is_hidden("#reader")
        page.fill("#source", TEXT)
        page.evaluate(
            "link => { location.hash = 'url=' + encodeURIComponent(link) }", LINK
        )
        page.wait_for_function("!location.hash")
        assert page.input_value("#source") == TEXT and page.is_hidden("#reader")
        print("Bookmarklet, blocked autoplay, scrub before play, stable controls and clean reload OK.")

        share(page, {"url": LINK, "title": "Shared page", "text": "Description"})
        assert page.inner_text("#title") == "An afternoon walk"
        page.click("#back")
        share(page, {"text": LINK})
        assert page.inner_text("#title") == "An afternoon walk"
        page.click("#back")
        share(page, {"text": "Shared text & punctuation. See " + LINK})
        assert page.inner_text("#copy") == "Shared text & punctuation. See " + LINK
        check_storage(page)
        print("Web Share Target accepts links and text without retaining the share.")
    finally:
        ctx.close()

    visits.clear()
    ctx, page = launch(True)
    try:
        wait_ready(page, cached=True)
        assert choose(page, "Spencer") == "Spencer"
        page.fill("#url", LINK)
        page.click("#submit")
        page.locator("#error").wait_for()
        assert "offline" in page.inner_text("#error")
        page.fill("#url", "")
        page.fill("#source", TEXT + "\n\nA second paragraph follows.")
        page.click("#submit")
        page.locator("#generation-failure #retry-generation").wait_for()
        assert page.is_hidden("#generation-line") and page.is_visible("#back")
        assert page.evaluate("audio.paused && !audio.src")
        assert not page.inner_text("#position")
        generated = page.evaluate("window.aligned")
        page.click("#retry-generation")
        page.wait_for_function(
            "window.aligned && !audio.paused && audio.currentTime > 0"
        )
        assert page.evaluate("window.aligned") == generated
        assert not page.inner_text("#playing")
        track = page.evaluate("audio.src")
        assert page.evaluate("navigator.mediaSession.metadata.title") == "Read aloud"
        assert page.evaluate("navigator.mediaSession.metadata.artist") == "read.samwho.dev"
        assert page.locator("#copy .buffered:has(.spoken)").text_content() == TEXT
        assert page.is_visible("#word-box.visible")
        assert page.locator("#follow").count() == 0
        assert page.evaluate("""() => {
            const copy = document.querySelector('#copy');
            const muted = getComputedStyle(copy).color;
            const inactive = copy.querySelectorAll('[data-sentence]:not(.speaking)');
            return getComputedStyle(copy.querySelector('.speaking')).color !== muted
                && inactive.length > 0
                && [...inactive].every(sentence => getComputedStyle(sentence).color === muted);
        }""")
        page.wait_for_function("""() => {
            const current = document.querySelector('#copy p.current');
            const p = current?.getBoundingClientRect();
            const top = document.querySelector('header').getBoundingClientRect().bottom;
            const bottom = document.querySelector('footer').getBoundingClientRect().top;
            return p && p.top >= top && p.bottom <= bottom && window.scrollY === 0
                && current.querySelector('.speaking .spoken');
        }""")
        page.wait_for_function(
            "document.querySelector('#copy .spoken')?.textContent !== 'Reading'"
        )
        page.evaluate("""() => {
            window.pausedWord = document.querySelector('#copy .spoken');
            window.pausedSentence = pausedWord.closest('.speaking');
            actions.pause();
        }""")
        assert not page.inner_text("#playing")
        assert page.get_attribute("#play", "aria-label") == "Play"
        assert page.evaluate("""() =>
            document.querySelector('#copy p.current .speaking .spoken') === pausedWord
            && pausedWord.closest('.speaking') === pausedSentence
        """)
        assert page.is_visible("#word-box.visible")
        second = page.locator('[data-index="0"] [data-sentence="1"]')
        second.click()
        assert second.evaluate("sentence => sentence.classList.contains('speaking')")
        assert page.locator("#copy .speaking").count() == 1
        page.wait_for_function("audio.paused && !audio.seeking && seek.valueAsNumber > 0.2")
        assert second.evaluate("sentence => sentence.classList.contains('speaking')")
        assert page.locator("#copy .spoken, #word-box.visible").count() == 0
        page.wait_for_selector("#save:visible")
        assert page.evaluate("navigator.mediaSession.metadata.artwork[0].src.endsWith('/icon-192.png')")
        with page.expect_download() as download:
            page.click("#save")
        assert download.value.suggested_filename.endswith(".mp3")
        assert download.value.path().stat().st_size > 1000
        assert page.locator("#copy .buffered").count() == 2
        elapsed, total = page.inner_text("#position").split(" / ")
        assert ":" in elapsed and ":" in total and "≈" not in total
        page.click("#speed")
        page.click('#speed-options button[value="4"]')
        assert page.inner_text("#speed") == "4×"
        assert page.is_hidden("#speed-options")
        assert page.evaluate("audio.playbackRate") == 4
        page.evaluate("actions.play()")
        # At 4× the final passage can be shorter than Playwright's selector
        # polling interval. Check for its visible highlight on each frame.
        page.wait_for_function("""() =>
            !!document.querySelector('[data-index="1"] .spoken')?.getClientRects().length
        """, timeout=3000)
        assert page.evaluate("audio.src") == track
        page.wait_for_function("!audio.paused && audio.currentTime > 0")
        assert page.evaluate("audio.playbackRate") == 4
        page.click("#speed")
        page.click('#speed-options button[value="1"]')
        page.evaluate("actions.seekbackward({})")
        page.wait_for_selector('[data-index="0"] .spoken')
        assert page.evaluate("audio.src") == track
        # Unsupported browsers retain the complete-file path after a voice change.
        page.evaluate("""() => {
            window.canStream = MediaSource.isTypeSupported;
            MediaSource.isTypeSupported = () => false;
            window.positionOverrides = [];
            const session = navigator.mediaSession;
            const setPosition = session.setPositionState.bind(session);
            session.setPositionState = state => {
                if (state) positionOverrides.push(state);
                setPosition(state);
            };
            const generation = document.querySelector('#generation-line');
            const seek = document.querySelector('#seek');
            window.sawGeneration = false;
            new MutationObserver(() => {
                const fill = parseFloat(seek.style.getPropertyValue('--generated'));
                if (!generation.hidden && generation.textContent.includes('Audio generation')
                    && fill > 0 && fill < 100 && !document.querySelector('#position').textContent
                    && audio.paused && !audio.src && !navigator.mediaSession.metadata
                    && document.querySelector('#play').disabled)
                    window.sawGeneration = true;
            }).observe(seek, {attributeFilter: ['style']});
        }""")
        assert choose(page, "Maeve") == "Maeve"
        page.wait_for_function("!audio.paused && audio.currentTime > 0")
        assert not page.inner_text("#playing")
        assert (
            page.locator("#copy .buffered:has(.spoken)")
            .text_content()
            .startswith("Reading")
        )
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        assert page.evaluate("sawGeneration") and page.is_hidden("#generation-line")
        assert page.eval_on_selector("#seek", "s => s.style.getPropertyValue('--generated')") == "100%"
        assert page.locator("footer s-progress, footer .spinner").count() == 0
        # Simulate the OS seeking the finished track while rendering is suspended.
        # Nothing should republish the old position, including when paused.
        assert page.evaluate("!!actions.seekto && !positionOverrides.length")
        native = page.evaluate("audio.src")
        play_y = page.locator("#play").bounding_box()["y"]
        page.evaluate("""() => {
            actions.pause();
            Object.defineProperty(document, 'hidden', {value: true, configurable: true});
            document.dispatchEvent(new Event('visibilitychange'));
            actions.seekto({seekTime: audio.duration - 0.5});
        }""")
        page.wait_for_function("!audio.seeking && audio.currentTime > audio.duration - 1")
        page.evaluate("""() => {
            delete document.hidden;
            document.dispatchEvent(new Event('visibilitychange'));
        }""")
        assert page.evaluate("audio.paused && document.querySelector('#next').disabled")
        assert page.locator("#play").bounding_box()["y"] == play_y
        page.evaluate("actions.seekto({seekTime: 1}); actions.play()")
        page.wait_for_selector('[data-index="0"] .spoken')
        assert page.evaluate("audio.currentTime >= 1 && !positionOverrides.length")
        assert page.evaluate("audio.src") == native
        page.click('#back')

        assert page.evaluate("!actions.seekto")
        # Hold synthesis after two real passages without mocking the decoder.
        # The reader should already be usable and seeks must stay in range.
        page.evaluate("""() => {
            MediaSource.isTypeSupported = window.canStream;
            const send = Worker.prototype.postMessage;
            window.gateAt = 3;
            Worker.prototype.postMessage = function(data, ...args) {
                if (data.voiceId && --window.gateAt === 0) {
                    window.resumeSpeech = () => send.call(this, data, ...args);
                    return;
                }
                send.call(this, data, ...args);
            };
            const append = SourceBuffer.prototype.appendBuffer;
            window.mp3Frames = [];
            SourceBuffer.prototype.appendBuffer = function(bytes) {
                if (window.rejectAppend) {
                    window.rejectAppend = false;
                    throw new DOMException('Buffer full', 'QuotaExceededError');
                }
                mp3Frames.push(bytes.slice(0));
                append.call(this, bytes);
            };
        }""")
        page.fill('#source', '\n\n'.join([TEXT] * 5))
        page.click('#submit')
        page.wait_for_function('''() => window.resumeSpeech && mp3Frames.length === 2
            && !audio.paused && audio.currentTime > 0''', timeout=30000)
        page.wait_for_selector('[data-index="0"] .spoken')
        assert page.is_visible('#generation-line') and page.is_hidden('#save')
        assert page.is_enabled('#play') and page.is_visible('#back')
        page.wait_for_function('''() => {
            const bar = document.querySelector('#generation-line').getBoundingClientRect();
            const paragraphs = document.querySelectorAll('#copy p');
            return bar.top >= paragraphs[1].getBoundingClientRect().bottom
                && bar.bottom <= paragraphs[2].getBoundingClientRect().top;
        }''')
        assert not page.inner_text('#position')
        assert page.eval_on_selector('#seek', '''seek => {
            const fill = parseFloat(seek.style.getPropertyValue('--generated'));
            return fill > 0 && fill < 100;
        }''')
        streaming, prefix = page.evaluate('[audio.src, audio.duration]')
        assert page.evaluate('''!!actions.seekto && !positionOverrides.length &&
            Number.isFinite(audio.duration) && Math.abs(audio.duration - audio.buffered.end(0)) < 0.1''')
        page.click('#play')
        page.click('#next')
        assert page.is_disabled('#next') and page.is_enabled('#prev')
        page.evaluate("""() => {
            const seek = document.querySelector('#seek');
            seek.value = seek.max;
            seek.dispatchEvent(new Event('input'));
            seek.dispatchEvent(new Event('change'));
        }""")
        assert page.eval_on_selector('#seek', '''seek =>
            seek.valueAsNumber < 2 && audio.currentTime <= audio.buffered.end(0)''')
        page.click('#prev')
        page.evaluate('resumeSpeech()')
        page.wait_for_function('t => mp3Frames.length === 5 && Number.isFinite(audio.duration) && audio.duration > t', arg=prefix + 1)
        assert page.evaluate('expected => audio.src === expected && audio.paused', streaming)
        assert page.evaluate('audio.duration') > prefix
        assert page.evaluate('!!actions.seekto && !positionOverrides.length')
        page.evaluate('t => actions.seekto({seekTime: t})', prefix + 1)
        page.wait_for_function(
            't => !audio.seeking && Math.abs(audio.currentTime - t) < 0.01',
            arg=prefix + 1, timeout=3000,
        )
        assert page.evaluate('audio.paused')
        page.evaluate('actions.seekto({seekTime: 0})')
        assert ' / ' in page.inner_text('#position')
        assert page.evaluate("""async () => {
            const saved = await (await fetch(document.querySelector('#save').href)).arrayBuffer();
            const played = new Uint8Array(await new Blob(mp3Frames).arrayBuffer());
            return played.length === saved.byteLength && new Uint8Array(saved).every((b, i) => b === played[i]);
        }""")
        page.click('#play')
        page.wait_for_selector('[data-index="0"] .spoken')
        page.click('#back')
        # Fail an append after a lock-screen seek. Keep the last passage
        # ungenerated until we've observed uninterrupted buffered playback.
        page.evaluate('window.resumeSpeech = null; window.gateAt = 3')
        page.fill('#source', '\n\n'.join([TEXT] * 4))
        page.click('#submit')
        page.wait_for_function('window.resumeSpeech && !audio.paused && audio.currentTime > 0')
        page.wait_for_function('audio.buffered.length && audio.buffered.end(0) > 12')
        assert page.evaluate('''!!actions.seekto && !positionOverrides.length &&
            Number.isFinite(audio.duration) && Math.abs(audio.duration - audio.buffered.end(0)) < 0.1''')
        page.evaluate('''() => {
            Object.defineProperty(document, 'hidden', {value: true, configurable: true});
            document.dispatchEvent(new Event('visibilitychange'));
            actions.seekto({seekTime: audio.duration - 5});
        }''')
        page.wait_for_function('!audio.seeking && audio.currentTime > 2')
        original, at = page.evaluate('[audio.src, audio.currentTime]')
        page.evaluate('''() => {
            window.interruptions = [];
            audio.addEventListener('pause', () => interruptions.push('pause'));
            new MutationObserver(() => interruptions.push('generation failure')).observe(
                document.querySelector('#generation-failure'), {attributeFilter: ['hidden']});
            delete document.hidden;
            document.dispatchEvent(new Event('visibilitychange'));
            window.rejectAppend = true;
            window.gateAt = 1;
            const resume = window.resumeSpeech;
            window.resumeSpeech = null;
            resume();
        }''')
        page.wait_for_function('window.resumeSpeech && !rejectAppend', timeout=10000)
        page.wait_for_function('at => audio.currentTime > at + 0.5', arg=at, timeout=3000)
        assert page.is_hidden('#save') and page.is_visible('#generation-line')
        assert page.evaluate('audio.src') == original and not page.evaluate('interruptions')
        page.evaluate('resumeSpeech()')
        page.wait_for_selector('#save[href]')
        assert page.evaluate('audio.src') == original and not page.evaluate('interruptions')
        # Seeking beyond the native prefix switches to the retained file.
        page.evaluate('actions.seekforward({seekOffset: 7})')
        page.wait_for_function(
            'at => !audio.paused && !audio.seeking && audio.currentTime > at + 6',
            arg=at, timeout=5000,
        )
        assert page.evaluate('audio.src') != original
        assert page.is_hidden('#generation-line')
        assert page.evaluate('!!actions.seekto && !interruptions.includes("generation failure")')
        page.wait_for_selector('[data-index="2"] .spoken', timeout=3000)
        print('Progressive playback, clamped seeking, exact download and rejected append fallback OK.')
        page.click("#speed")
        page.click('#speed-options button[value="1.5"]')
        preferences["read.speed"] = "1.5"
        page.reload()
        wait_ready(page, cached=True)
        assert page.text_content("#speed") == "1.5×"
        assert page.get_attribute("#speed", "aria-label") == "Playback speed: 1.5×"
        assert page.get_attribute('#speed-options [aria-pressed="true"]', "value") == "1.5"
        assert page.evaluate("audio.playbackRate === 1.5 && audio.defaultPlaybackRate === 1.5")
        print("Voice and speed survive offline reload; only those preferences are stored.")
        assert not page.input_value("#source") and not page.text_content("#copy")
        assert page.is_visible("#home")
        check_storage(page)
        assert not errors, errors
        for method, address in visits:
            if urlparse(address).scheme in ("http", "https"):
                assert (
                    method == "GET"
                    and address.startswith(URL)
                    and "?install=" not in address
                ), address
        print(
            "Cold offline start, real playback, word alignment, seeking, voice changes and no article persistence OK."
        )
    finally:
        ctx.close()


if __name__ == "__main__":
    with sync_playwright() as p, tempfile.TemporaryDirectory() as temp:
        check(p.chromium, str(Path(temp).resolve()))
