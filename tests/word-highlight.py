# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright"]
# ///
"""Check word highlight geometry and motion without downloading speech models."""

import os
import shutil
import subprocess
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
MATCHES_WORD = """count => {
    const word = document.querySelector('.spoken');
    const rects = [...word.getClientRects()];
    const boxes = [...document.querySelectorAll('#word-box.visible > div')];
    return rects.length === count && boxes.length === count && rects.every((r, i) => {
        const b = boxes[i].getBoundingClientRect();
        return [b.left - r.left + 3, b.top - r.top + 2,
                b.right - r.right - 3, b.bottom - r.bottom - 2]
            .every(delta => Math.abs(delta) < 1);
    });
}"""


def check(page, code):
    page.set_content('''<header></header><article><h1 id="title"></h1>
        <div id="narration"><div id="word-box" aria-hidden="true"></div><div id="copy"></div></div>
        </article><footer></footer>''')
    page.add_style_tag(path=ROOT / "web/controls.css")
    page.add_style_tag(path=ROOT / "web/style.css")
    page.add_style_tag(content='#copy { font: 20px/1.5 "Liberation Mono", monospace; width: 12ch }')
    page.evaluate('''async code => {
        const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
        try {
            const { render, moveTo, highlight, clearWord, selectSentence } = await import(url);
            const text = 'one long-word two';
            const words = [...text.matchAll(/\\S+/g)].map(m => ({value: m[0], start: m.index, sentence: 0}));
            render({text}, [{text, words, paragraph: 0}]);
            moveTo(0);
            window.showWord = word => highlight(0, {word, target: word, slideMs: 0});
            window.clearWord = clearWord;
            window.selectSplitSentence = () => {
                render({text: 'First sentence. Second one.'}, [
                    {paragraph: 0, text: 'First', words: [{start: 0, sentence: 0}]},
                    {paragraph: 0, text: 'sentence. Second one.', words: [
                        {start: 6, sentence: 0}, {start: 16, sentence: 1}, {start: 23, sentence: 1},
                    ]},
                ]);
                moveTo(0);
                selectSentence(1, 0);
            };
        } finally {
            URL.revokeObjectURL(url);
        }
    }''', code)
    page.evaluate("showWord(0)")
    page.wait_for_function(MATCHES_WORD, arg=1)
    page.evaluate("showWord(1)")
    page.wait_for_function(MATCHES_WORD, arg=2)
    page.locator("#copy").evaluate("copy => copy.style.width = '30ch'")
    page.wait_for_function(MATCHES_WORD, arg=1)
    page.locator("#copy").evaluate("copy => copy.style.width = '12ch'")
    page.wait_for_function(MATCHES_WORD, arg=2)
    page.evaluate("showWord(2)")
    page.wait_for_function(MATCHES_WORD, arg=1)
    page.locator("#copy").evaluate("copy => copy.style.width = '30ch'")
    page.wait_for_function(MATCHES_WORD, arg=1)
    # An update at an onset (no look-ahead) must still interpolate in WebKit.
    animated = page.evaluate('''() => {
        const box = document.querySelector('#word-box > div');
        const from = box.getBoundingClientRect().left;
        const to = document.querySelector('[data-sentence] > span').getBoundingClientRect().left - 3;
        window.showWord(0);
        const slide = box.getAnimations().find(a => a.transitionProperty === 'transform');
        if (!slide) return false;
        // Sample the midpoint without depending on how fast CI paints frames.
        slide.pause();
        slide.currentTime = slide.effect.getComputedTiming().duration / 2;
        const x = box.getBoundingClientRect().left;
        slide.finish();
        return x < from - 1 && x > to + 1;
    }''')
    assert animated == page.evaluate("matchMedia('(prefers-reduced-motion: no-preference)').matches")
    page.wait_for_function(MATCHES_WORD, arg=1)
    assert page.locator("#word-box > div").evaluate("e => getComputedStyle(e).borderWidth") == "0px"
    page.evaluate("clearWord()")
    assert page.locator("#word-box.visible, .spoken").count() == 0
    page.evaluate("selectSplitSentence()")
    assert page.locator(".speaking").all_text_contents() == ["First", "sentence. "]
    assert page.locator("#word-box.visible, .spoken").count() == 0


if __name__ == "__main__":
    code = subprocess.check_output(["bun", "build", "web/reading.ts"], cwd=ROOT, text=True)
    with sync_playwright() as p:
        if os.getenv("READER_BROWSER") == "webkit":
            browser = p.webkit.launch()
        else:
            browser = p.chromium.launch(executable_path=shutil.which("chromium"))
        for motion in ("no-preference", "reduce"):
            page = browser.new_page(reduced_motion=motion)
            check(page, code)
            page.close()
    print(f"{browser.browser_type.name}: word highlights slide and follow wrapped fragments.")
