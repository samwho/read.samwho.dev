import "./bookmark.ts";
declare const __APP_URL__: string;

// Give feedback even if the app's own modules are slow or unreachable.
const opening = document.getElementById("opening")!;
const slow = setTimeout(() => (opening.hidden = false), 400);
const reload = opening.querySelector("a")!;
const stuck = setTimeout(() => (reload.hidden = false), 10000);
try {
  await import(__APP_URL__);
  opening.hidden = true;
} catch (error) {
  console.error(error);
  opening.querySelector("span")!.textContent = "Couldn’t load the reader.";
  opening.hidden = reload.hidden = false;
} finally {
  clearTimeout(slow);
  clearTimeout(stuck);
}
