// The layout model and the text coordinates share one square viewport.
export const layoutSize = 800;

interface Run {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

// PP-DocLayoutV3: abstract, document title, paragraph title, text, vertical text.
const prose = new Set([0, 6, 17, 22, 23]);

function paragraph(runs: Run[]) {
  runs.sort((a, b) => a.y - b.y);
  const lines: Run[][] = [];
  for (const run of runs) {
    const line = lines.at(-1);
    if (!line || run.y - line[0].y > run.h * 0.5) lines.push([run]);
    else line.push(run);
  }
  return lines
    .map((line) => {
      line.sort((a, b) => a.x - b.x);
      let text = "",
        end = -Infinity;
      for (const run of line) {
        if (run.x - end > run.h * 0.15) text += " ";
        text += run.text;
        end = run.x + run.w;
      }
      return text.trim();
    })
    .join("\n")
    .replace(/(\p{L})[-\u00ad]\n(?=\p{Ll})/gu, "$1")
    .replace(/\s+/g, " ");
}

export function pageBlocks(boxes: Float32Array, runs: Run[]) {
  const blocks = [];
  let detected = false;
  for (let i = 0; i < boxes.length; i += 7) {
    const [type, score, left, top, right, bottom, order] = boxes.subarray(i, i + 7);
    if (score < 0.4) continue;
    detected = true;
    if (prose.has(type)) blocks.push({ type, left, top, right, bottom, order, runs: [] as Run[] });
  }
  // A sparse page may have no confident detections at all. Preserve its
  // embedded text, but don't undo an explicit table/figure exclusion.
  if (!detected && runs.length) return [{ type: 22, text: paragraph(runs) }];
  // Detections arrive in confidence order. Assign each text run only once,
  // even when a heading and its containing section overlap.
  for (const run of runs) {
    const x = run.x + run.w / 2;
    const block = blocks.find(
      (b) => x >= b.left - 2 && x <= b.right + 2 && run.y >= b.top - 2 && run.y <= b.bottom + 2,
    );
    block?.runs.push(run);
  }
  return blocks
    .filter((b) => b.runs.length)
    .sort((a, b) => a.order - b.order)
    .map((b) => ({ type: b.type, text: paragraph(b.runs) }));
}
