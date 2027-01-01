export {};
const prefix = new URL("./#url=", location.href).href;
document.querySelector<HTMLElement>("#local")!.hidden = location.protocol === "https:";
document.querySelector<HTMLElement>("#prefix")!.textContent = prefix;
const code = document.querySelector<HTMLElement>("#code")!;
const bookmark = document.querySelector<HTMLAnchorElement>("#bookmark")!;
const script = `void(location.href=${JSON.stringify(prefix)}+encodeURIComponent(location.origin+location.pathname+location.search))`;
bookmark.href = code.textContent = "javascript:" + encodeURIComponent(script);
bookmark.onclick = (event) => event.preventDefault();

const feedback = document.querySelector<HTMLElement>("#feedback")!;
let timeout: number;
async function copy() {
  clearTimeout(timeout);
  try {
    await navigator.clipboard.writeText(code.textContent!);
    feedback.textContent = "Copied";
  } catch {
    document.querySelector("details")!.open = true;
    feedback.textContent = "Select and copy the code below.";
  }
  timeout = setTimeout(() => (feedback.textContent = ""), 3000);
}
code.addEventListener("command", copy);
if (!("commandForElement" in HTMLButtonElement.prototype))
  document.querySelector("button")!.onclick = copy;
