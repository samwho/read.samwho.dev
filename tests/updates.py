# /// script
# dependencies = ["playwright"]
# ///
"""Serve two releases on one origin, keeping tabs and their offline caches alive."""

import hashlib
import json
import shutil
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

PUBLIC = Path(__file__).resolve().parents[1] / "public"


def release(number):
    # Use the built app and worker. Replace the large model with a tiny fixture
    # and give the runtime a new key, as happened when switching bundlers.
    header, worker = (PUBLIC / "sw.js").read_bytes().split(b"\n", 1)
    shell = json.loads(header.removeprefix(b"self.shell = ").removesuffix(b";"))
    shell["key"] = f"{number:016x}"
    files = {path: (PUBLIC / path).read_bytes() for path, _, _ in shell["files"]}
    files["index.html"] = files["index.html"].replace(
        b"<title>", f"<title>Release {number}: ".encode()
    )
    packs = json.loads(files["vendor/packs.json"])["packs"]
    packs["runtime"]["key"] = f"runtime{number}"
    for path, _, digest in packs["runtime"]["files"]:
        files[path] = (PUBLIC / path).read_bytes()
        for index, _ in enumerate(packs["runtime"]["chunks"].get(digest, [])):
            part = f"vendor/chunks/{digest}/{index}.bin"
            files[part] = (PUBLIC / part).read_bytes()
    files["vendor/phonon/test.bin"] = b"saved model"
    packs["phonon"]["files"] = [
        ["vendor/phonon/test.bin", 11, hashlib.sha256(b"saved model").hexdigest()]
    ]
    files["vendor/packs.json"] = json.dumps({"packs": packs}).encode()
    for entry in shell["files"]:
        data = files[entry[0]]
        entry[1:] = [len(data), hashlib.sha256(data).hexdigest()]
    files["sw.js"] = b"self.shell = " + json.dumps(shell).encode() + b";\n" + worker
    files["version.json"] = json.dumps({"version": shell["key"]}).encode()
    return files


class Origin(SimpleHTTPRequestHandler):
    def do_GET(self):
        url = urlsplit(self.path)
        path = url.path.lstrip("/") or "index.html"
        data = self.server.files.get(path)
        if data is None:
            self.send_error(404)
            return
        self.server.requests.append(self.path)
        self.send_response(200)
        self.send_header("Content-Type", self.guess_type(path))
        self.send_header("Cache-Control", "public, max-age=31536000")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


def check(browser, server):
    origin = f"http://127.0.0.1:{server.server_port}/"
    context = browser.new_context(locale="fr-CA")
    context.set_default_timeout(10000)
    page = context.new_page()
    page.goto(origin)
    page.locator("#download").wait_for()
    # Fail the first model write only, not the subsequent clean installation.
    page.evaluate("""() => {
        const put = Cache.prototype.put;
        Cache.prototype.put = function(key, response) {
            if (String(key).endsWith('/test.bin')) {
                Cache.prototype.put = put;
                return Promise.reject(new TypeError('Internal error'));
            }
            return put.call(this, key, response);
        };
    }""")
    assert not any("?install=" in path or "/vendor/extractor/" in path for path in server.requests)
    assert page.input_value("#voice select") == "Coralie"
    first_size = page.inner_text("#download")
    assert "PDF" not in page.inner_text("#download-prompt")
    page.click("#download")
    ready = "!document.querySelector('#url').disabled"
    page.locator("#retry").wait_for()
    assert "save the speech model" in page.inner_text("#status")
    details = page.inner_text("#setup-error")
    assert "Cache.put · test.bin" in details and "TypeError: Internal error" in details
    assert "MB" in details and "app " in details
    page.click("#retry")
    page.wait_for_function(ready)
    assert not page.text_content("#setup-error")
    assert page.title().startswith("Release 1:")
    draft = context.new_page()
    draft.goto(origin)
    draft.wait_for_function(ready)
    draft.fill("#source", "Keep this text")
    server.requests.clear()
    # One server still has stale bytes. The partial install must not replace
    # a working offline reader, even when the server responds with HTTP 200.
    server.files = release(2)
    server.files["vendor/packs.json"] = b"{}"
    page.evaluate("""async () => {
        const registration = await navigator.serviceWorker.ready;
        registration.onupdatefound = () => {
            const installing = registration.installing;
            installing.onstatechange = () => { window.installState = installing.state; };
        };
        document.dispatchEvent(new Event('visibilitychange'));
    }""")
    page.wait_for_function("window.installState === 'redundant'")
    assert page.title().startswith("Release 1:")
    assert "/sw.js?build=0000000000000002" in server.requests
    server.files = release(2)
    # Simulate returning to a suspended tab without making a navigation.
    page.evaluate(
        "window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true}))"
    )
    page.wait_for_function("document.title.startsWith('Release 2:')")
    page.wait_for_function(ready)
    assert not any("test.bin" in path for path in server.requests)
    assert draft.input_value("#source") == "Keep this text"
    assert draft.title().startswith("Release 1:")
    draft.fill("#source", "")
    draft.wait_for_function("document.title.startsWith('Release 2:')")
    context.set_offline(True)
    assert page.reload().from_service_worker
    page.wait_for_function(ready)
    assert page.title().startswith("Release 2:")
    notices = page.evaluate("async () => (await fetch('./third-party.txt')).text()")
    assert "GNU LESSER GENERAL PUBLIC LICENSE" in notices
    assert "Mozilla Public License Version 2.0" in notices
    assert "Copyright 2026 Blixt" in notices
    # The unbundled LGPL encoder must still load from the shell when offline.
    assert page.evaluate("""() => new Promise((resolve, reject) => {
        const worker = new Worker('./mp3.js', {type: 'module'});
        worker.onerror = event => reject(new Error(event.message));
        worker.onmessage = ({data}) => {
            worker.terminate();
            if (data.error) reject(new Error(data.error));
            else resolve(data.bytes.byteLength > 0);
        };
        worker.postMessage({blob: new Blob([new Int16Array(2400)]), last: true});
    })""")
    print(
        "Failed update recovery, open-tab upgrade, saved draft, model reuse and offline restart OK."
    )

    draft.close()
    context.set_offline(False)
    page.select_option("#voice select", "Tilly")
    page.evaluate("""() => {
        localStorage.setItem('read.speed', '2');
        localStorage.setItem('unrelated', 'keep');
    }""")
    page.once("dialog", lambda dialog: dialog.dismiss())
    page.goto(origin + "?reset=1")
    page.wait_for_function(ready)
    assert page.url == origin
    assert page.input_value("#voice select") == "Tilly"
    assert page.text_content("#speed") == "2×"

    page.evaluate("""async () => {
        const {packs} = await (await fetch('./vendor/packs.json')).json();
        const pdf = await caches.open('read-pack-' + packs.pdf.key);
        await pdf.put('/vendor/pdf/layout.onnx', new Response('pdf'));
        await caches.open('unrelated');
        await (await caches.open('read-parts-test-abc')).put('/checkpoint', new Response('part'));
    }""")
    server.requests.clear()
    page.once("dialog", lambda dialog: dialog.accept())
    page.goto(origin + "?reset=1&seed=42", wait_until="commit")
    page.locator("#download").wait_for()
    assert page.url == origin + "?seed=42"
    assert page.evaluate("Object.fromEntries(Object.entries(localStorage))") == {"unrelated": "keep"}
    assert page.input_value("#voice select") == "Coralie"
    assert page.text_content("#speed") == "1×"
    assert page.is_disabled("#url")
    assert page.inner_text("#download") == first_size
    assert "PDF" not in page.inner_text("#download-prompt")
    assert not any("?install=" in path or "/vendor/extractor/" in path for path in server.requests)
    assert page.evaluate("""async () => {
        const names = await caches.keys();
        return names.includes('unrelated') && !names.includes('read-parts-test-abc')
            && !await caches.match('/vendor/phonon/test.bin')
            && !await caches.match('/vendor/extractor/article_bg.wasm')
            && !await caches.match('/vendor/pdf/layout.onnx');
    }""")
    page.click("#download")
    page.wait_for_function(ready)
    assert page.reload().from_service_worker
    page.wait_for_function(ready)
    print("Cancelling reset keeps downloads; confirming restores first-time setup once.")

    # Old options and unavailable storage must not prevent a cached launch.
    page.evaluate("""() => {
        localStorage.setItem('read.voice', 'Retired voice');
        localStorage.setItem('read.speed', '99');
    }""")
    page.reload()
    page.wait_for_function(ready)
    assert page.input_value("#voice select") == "Coralie"
    assert page.text_content("#speed") == "1×"
    page.add_init_script("""Object.defineProperty(window, 'localStorage', {
        get() { throw new DOMException('Blocked', 'SecurityError'); }
    })""")
    page.reload()
    page.wait_for_function(ready)
    page.select_option("#voice select", "Maeve")
    assert page.input_value("#voice select") == "Maeve"
    print("Unavailable preferences fall back to browser language and normal speed.")


if __name__ == "__main__":
    with (
        ThreadingHTTPServer(("127.0.0.1", 0), Origin) as server,
        sync_playwright() as p,
    ):
        server.files = release(1)
        server.requests = []
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            with p.chromium.launch(executable_path=shutil.which("chromium")) as browser:
                check(browser, server)
        finally:
            server.shutdown()
