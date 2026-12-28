interface Hunk {
  oldStart: number;
  newStart: number;
  lines: string[];
}

interface Source {
  path: string;
  kind: string;
  hunks: { normal: Hunk[] };
}

// In a partial diff, unchanged neighbours and a second failure path can
// disappear entirely. Quote only the compared lines, never infer execution.
const appendTo = (line: string) =>
  /^(?:if\s*\([^;{}]*\)\s*)?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*(?:\+=|\.push\()/.exec(line.trim())?.[1];

export function outcomeContext(files: Source[], room: number): string {
  if (room < 90) return "";
  let order = "", failure = "", budget = 12_000;
  outer: for (const file of files) {
    if (file.kind !== "source" || !/^[\w./-]{1,140}\.[cm]?[jt]sx?$/.test(file.path)) continue;
    for (const hunk of file.hunks.normal) {
      let base = hunk.oldStart, head = hunk.newStart;
      let exit = "";
      for (const [index, line] of hunk.lines.entries()) {
        if (--budget < 0 || (order && failure)) break outer;
        const text = line.slice(1, 181).trim();
        // A hunk can span adjacent functions. Only pair a contiguous replacement.
        if (!/^[+-]/.test(line) || /^(?:}|(?:export\s+)?(?:async\s+)?function\b)/.test(text)) exit = "";
        if (line.length <= 180 && !/[\x00-\x08\x0a-\x1f\x7f-\x9f]/.test(text)) {
          if (line.startsWith("-") && /^if\s*\(.*\)\s*(?:return|throw)\b/.test(text)) exit = `-${base}|${text}`;
          if (line.startsWith("+")) {
            if (!failure && exit && /^(?:if\s*\([^;{}]*\)\s*)?[A-Za-z_$][\w$]*\.(?:set|push|add)\(/.test(text)) {
              failure = `Check what callers receive if one item fails, including other items and retries (${file.path})\n${exit}\n+${head}|${text}\n`;
            }
            const append = appendTo(text);
            if (!order && append && index > 0 && index + 1 < hunk.lines.length) {
              const adjacent = [hunk.lines[index - 1], hunk.lines[index + 1]];
              if (adjacent.every(s => s.startsWith(" ") && s.length <= 105 && !/[\x00-\x08\x0a-\x1f\x7f-\x9f]/.test(s)
                && appendTo(s) === append)) {
                order = `Check output order in ${file.path} (head)\n ${head - 1}|${adjacent[0].trim()}\n+${head}|${text}\n ${head + 1}|${adjacent[1].trim()}\n`;
              }
            }
          }
        }
        if (!line.startsWith("+")) base++;
        if (!line.startsWith("-")) head++;
      }
    }
  }
  let note = "";
  for (const candidate of [order, failure]) {
    if (Buffer.byteLength(note + candidate) <= room) note += candidate;
  }
  return note;
}
