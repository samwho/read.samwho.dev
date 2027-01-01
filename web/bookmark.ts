// Build the bookmark locally so it targets this reader even on a preview.
// Only pass the article URL, never the page contents or its fragment.
const prefix = new URL("./#url=", location.href).href;
const script = `void(location.href=${JSON.stringify(prefix)}+encodeURIComponent(location.origin+location.pathname+location.search))`;
const bookmark = document.querySelector<HTMLAnchorElement>("#bookmark")!;
bookmark.href = "javascript:" + encodeURIComponent(script);

const feedback = document.getElementById("bookmark-feedback")!;
const code = document.getElementById("bookmark-code")!;
let timeout: number;
async function copy() {
  clearTimeout(timeout);
  try {
    await navigator.clipboard.writeText(bookmark.href);
    code.hidden = true;
    feedback.textContent = "Bookmark URL copied.";
    timeout = setTimeout(() => (feedback.textContent = ""), 3000);
  } catch {
    feedback.textContent = "Select and copy the bookmark URL below.";
    code.textContent = bookmark.href;
    code.hidden = false;
  }
}

// The link is draggable, but must not run against the reader itself.
bookmark.onclick = (event) => {
  event.preventDefault();
  copy();
};
document.getElementById("copy-bookmark")!.onclick = copy;
