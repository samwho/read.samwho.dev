import type { Article, Passage } from "./types.ts";
import type { wordFrame } from "./timing.ts";

const copy = document.querySelector<HTMLElement>("#copy")!;
const article = document.querySelector<HTMLElement>("article")!;
const title = document.querySelector<HTMLElement>("#title")!;
const header = document.querySelector<HTMLElement>("header")!;
const footer = document.querySelector<HTMLElement>("footer")!;
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const narration = document.querySelector<HTMLElement>("#narration")!;
const line = document.querySelector<HTMLElement>("#generation-line")!;
const box = document.querySelector<HTMLElement>("#word-box")!;
let parts: Passage[] = [];
let spans: HTMLSpanElement[] = [];
let passage: HTMLSpanElement | null = null;
let current: HTMLElement | null = null;
let spoken: HTMLSpanElement | null = null;
let boxTarget: HTMLSpanElement | null = null;
let synthesizing: HTMLSpanElement | null = null;
let wordSpans: HTMLSpanElement[] = [];
let sentenceSpans: Iterable<Element> = [];
let hideLine: number, hideBox: number;
let middle: number, available: number, scrollTarget: number | undefined;

// Both markers live in article coordinates, so scrolling doesn't require
// an animation loop. Re-measure when the column wraps or its fonts change.
function placeLine() {
  if (!synthesizing) return;
  const paragraph = synthesizing.parentElement!;
  const gap = parseFloat(getComputedStyle(paragraph).marginBottom);
  const y = paragraph.offsetTop - gap / 2;
  line.style.transform = `translateY(calc(${y}px - 50%))`;
}

function placeBox() {
  if (!boxTarget) return;
  const word = boxTarget.getBoundingClientRect();
  const origin = narration.getBoundingClientRect();
  box.style.width = word.width + 6 + "px";
  box.style.height = word.height + 4 + "px";
  box.style.transform = `translate(${word.left - origin.left - 3}px, ${word.top - origin.top - 2}px)`;
}

// Leave only the space needed to keep the final line above the player.
function layout() {
  if (!copy.firstElementChild) return;
  const top = getComputedStyle(header).position === "sticky" ? header.offsetHeight : 0;
  available = innerHeight - footer.offsetHeight - top;
  middle = top + available / 2;
  article.style.paddingBlockEnd = `${footer.offsetHeight}px`;
  placeLine();
  placeBox();
  centerParagraph();
}

const observer = new ResizeObserver(layout);
for (const element of [header, title, narration, footer]) observer.observe(element);
window.addEventListener("resize", layout);

export function generating(index: number | null) {
  clearTimeout(hideLine);
  synthesizing = index === null ? null : spans[index];
  if (!synthesizing) {
    // The worker briefly goes idle between consecutive passages.
    hideLine = setTimeout(() => line.classList.remove("visible"), 100);
    return;
  }
  placeLine();
  line.classList.add("visible");
}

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
  copy.classList.remove("reading");
  if (scrollTarget != null) window.scrollTo({ top: scrollY, behavior: "instant" });
  scrollTarget = undefined;
  box.classList.remove("visible");
}

export function reset() {
  moveTo(null);
  generating(null);
  line.classList.remove("visible");
  line.style.removeProperty("transform");
  box.style.removeProperty("transform");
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
  window.scrollTo({ top: target, behavior: reducedMotion.matches ? "instant" : "smooth" });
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
    // Keep the handoff short when the previous passage's spans are gone.
    const betweenClips = !boxTarget && box.classList.contains("visible");
    boxTarget = destination;
    box.style.setProperty("--slide", (betweenClips ? 45 : slideMs) + "ms");
    placeBox();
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
    copy.classList.add("reading");
  }
  if (!spoken.parentElement!.classList.contains("speaking")) {
    for (const span of sentenceSpans) span.classList.remove("speaking");
    const id = parts[index].words[word].sentence;
    sentenceSpans = current.querySelectorAll(`[data-sentence="${id}"]`);
    for (const span of sentenceSpans) span.classList.add("speaking");
  }
  spoken.classList.add("spoken");
  centerParagraph();
}
