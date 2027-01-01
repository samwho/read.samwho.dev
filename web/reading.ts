import type { Article, Passage } from "./types.ts";
import type { wordFrame } from "./timing.ts";

const copy = document.querySelector<HTMLElement>("#copy")!;
const article = document.querySelector<HTMLElement>("article")!;
const title = document.querySelector<HTMLElement>("#title")!;
const header = document.querySelector<HTMLElement>("header")!;
const footer = document.querySelector<HTMLElement>("footer")!;
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const narration = document.querySelector<HTMLElement>("#narration")!;
const box = document.querySelector<HTMLElement>("#word-box")!;
let parts: Passage[] = [];
let spans: HTMLSpanElement[] = [];
let passage: HTMLSpanElement | null = null;
let current: HTMLElement | null = null;
let spoken: HTMLSpanElement | null = null;
let boxTarget: HTMLSpanElement | null = null;
let wordSpans: HTMLSpanElement[] = [];
let sentenceSpans: Iterable<Element> = [];
let hideBox: number;
let middle: number, available: number, scrollTarget: number | undefined;

function placeBox(slideMs = 0) {
  if (!boxTarget) return;
  // The bounding box of a wrapped word also covers the unrelated text between
  // its fragments. Paint each inline fragment separately instead.
  const rects = Array.from(boxTarget.getClientRects()).filter(({ width, height }) => width && height);
  const origin = narration.getBoundingClientRect();
  const slide = rects.length === 1 && box.childElementCount === 1 ? slideMs : 0;
  box.style.setProperty("--slide", slide + "ms");
  while (box.childElementCount > rects.length) box.lastElementChild!.remove();
  for (const [i, rect] of rects.entries()) {
    const fragment = (box.children[i] as HTMLElement | undefined) ??
      box.appendChild(document.createElement("div"));
    fragment.style.width = rect.width + 6 + "px";
    fragment.style.height = rect.height + 4 + "px";
    fragment.style.transform = `translate(${rect.left - origin.left - 3}px, ${rect.top - origin.top - 2}px)`;
  }
}

// Leave only the space needed to keep the final line above the player.
function layout() {
  if (!copy.firstElementChild) return;
  const top = getComputedStyle(header).position === "sticky" ? header.offsetHeight : 0;
  available = innerHeight - footer.offsetHeight - top;
  middle = top + available / 2;
  article.style.paddingBlockEnd = `${footer.offsetHeight}px`;
  placeBox();
  centerParagraph();
}

const observer = new ResizeObserver(layout);
for (const element of [header, title, narration, footer]) observer.observe(element);
window.addEventListener("resize", layout);

export function render(article: Article, passages: Passage[]) {
  moveTo(null);
  parts = passages;
  spans = [];
  let index = 0;
  copy.replaceChildren();
  for (const [number, paragraph] of article.text.split("\n\n").entries()) {
    const p = document.createElement("p");
    let offset = 0;
    while (parts[index]?.paragraph === number) {
      const { words, text } = parts[index];
      const start = words[0].start;
      const span = document.createElement("span");
      // Keep sentence fragments even when only part of a sentence fits a clip.
      let first = 0;
      for (let i = 1; i <= words.length; i++) {
        if (words[i]?.sentence === words[first].sentence) continue;
        const sentence = document.createElement("span");
        sentence.dataset.sentence = String(words[first].sentence);
        const end = i === words.length ? text.length : words[i].start - start;
        sentence.textContent = text.slice(words[first].start - start, end);
        span.append(sentence);
        first = i;
      }
      span.dataset.index = String(index++);
      p.append(paragraph.slice(offset, start), span);
      spans.push(span);
      offset = start + text.length;
    }
    p.append(paragraph.slice(offset));
    copy.append(p);
  }
  return parts;
}

export function buffered(index: number) {
  spans[index].classList.add("buffered");
}

export function clearBuffered() {
  for (const span of copy.querySelectorAll(".buffered")) span.classList.remove("buffered");
}

export function clearWord() {
  clearTimeout(hideBox);
  spoken?.classList.remove("spoken");
  spoken = boxTarget = null;
  for (const span of sentenceSpans) span.classList.remove("speaking");
  sentenceSpans = [];
  current?.classList.remove("current");
  current = null;
  if (scrollTarget != null) window.scrollTo({ top: scrollY, behavior: "instant" });
  scrollTarget = undefined;
  box.classList.remove("visible");
}

function focusSentence(paragraph: Element, sentence: number) {
  for (const span of sentenceSpans) span.classList.remove("speaking");
  sentenceSpans = paragraph.querySelectorAll(`[data-sentence="${sentence}"]`);
  for (const span of sentenceSpans) span.classList.add("speaking");
}

export function selectSentence(index: number, sentence: number) {
  clearWord();
  focusSentence(spans[index].parentElement!, sentence);
}

export function reset() {
  moveTo(null);
  box.replaceChildren();
  copy.replaceChildren();
  parts = spans = [];
}

function centerParagraph() {
  if (!spoken || !current || !(available > 0)) return;
  const paragraph = current.getBoundingClientRect();
  const rect = paragraph.height > available ? spoken.getBoundingClientRect() : paragraph;
  const desired = scrollY + rect.top + rect.height / 2 - middle;
  const limit = document.documentElement.scrollHeight - innerHeight;
  const target = Math.max(0, Math.min(desired, limit));
  // Don't restart a smooth scroll on each word of the same paragraph.
  if (Math.abs(target - (scrollTarget ?? scrollY)) < 1) return;
  scrollTarget = target;
  // Land directly on a distant passage after scrubbing. Keep nearby changes
  // smooth without making the reader travel through pages of skipped text.
  const jump = reducedMotion.matches || Math.abs(target - scrollY) > available;
  window.scrollTo({ top: target, behavior: jump ? "instant" : "smooth" });
}

// Resume following after manual scrolling, but leave the page alone on pause.
function resumeFollowing() {
  scrollTarget = undefined;
  centerParagraph();
}

if (Reflect.has(document, "onscrollend")) {
  document.addEventListener("scrollend", resumeFollowing);
} else {
  let timer: number;
  document.addEventListener("scroll", () => {
    clearTimeout(timer);
    timer = setTimeout(resumeFollowing, 150);
  });
}

// Only wrap words near playback. Keep the same box across clip boundaries
// so the first word of a paragraph slides in from the previous one.
export function moveTo(index: number | null) {
  if (index === null) clearWord();
  else if (spoken) {
    spoken.classList.remove("spoken");
    spoken = boxTarget = null;
    hideBox = setTimeout(clearWord, 150);
  }
  const previous = passage;
  passage = index === null ? null : spans[index];
  if (previous === passage) return;
  if (previous) {
    for (const sentence of previous.children) sentence.replaceChildren(sentence.textContent);
  }
  wordSpans = [];
  if (!passage) return;
  for (const sentence of passage.children) {
    const fragment = document.createDocumentFragment();
    for (const token of sentence.textContent.match(/\S+|\s+/gu) ?? []) {
      if (/^\s/u.test(token)) {
        fragment.append(token);
      } else {
        const span = document.createElement("span");
        span.textContent = token;
        wordSpans.push(span);
        fragment.append(span);
      }
    }
    sentence.replaceChildren(fragment);
  }
}

export function highlight(index: number, { word, target, slideMs }: ReturnType<typeof wordFrame>) {
  if (!passage?.parentElement) return;
  const destination = wordSpans[reducedMotion.matches ? word : target];
  if (boxTarget !== destination) {
    // A late audio-clock update can miss the look-ahead window entirely.
    // Still slide from the previous word instead of jumping at that onset.
    const slide = box.classList.contains("visible") ? Math.max(85, slideMs) : 0;
    boxTarget = destination;
    placeBox(slide);
    box.classList.add("visible");
  }
  const next = wordSpans[word];
  if (spoken === next) return;
  clearTimeout(hideBox);
  spoken?.classList.remove("spoken");
  spoken = next;
  if (current !== passage.parentElement) {
    current?.classList.remove("current");
    current = passage.parentElement;
    current.classList.add("current");
  }
  if (!spoken.parentElement!.classList.contains("speaking"))
    focusSentence(current, parts[index].words[word].sentence);
  spoken.classList.add("spoken");
  if (available > 0) centerParagraph();
  else layout(); // Playback can start before the first resize observation.
}
