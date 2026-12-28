interface Hunk {
  oldStart: number;
  newStart: number;
  lines: string[];
}

interface Source {
  path: string;
  previousPath?: string;
  kind: string;
  hunks: { normal: Hunk[] };
}

// In a partial diff, unchanged neighbours and a second failure path can
// disappear entirely. Quote only the compared lines, never infer execution.
const appendTo = (line: string) =>
  /^(?:if\s*\([^;{}]*\)\s*)?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*(?:\+=|\.push\()/.exec(line.trim())?.[1];
const safe = (line: string) => line.length <= 180 && !/[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029]/.test(line);

// Large table-driven tests often put the only assertion in a helper. Keep
// the added test title, invocation and a row beginning with a string literal.
function tableExample(path: string, lines: string[], index: number, head: number): string {
  const call = lines[index + 1];
  if (!call || !safe(call) || !/^\+\s*[\w$]+\(\[$/.test(call)) return "";
  for (let i = index + 2; i <= index + 9 && i < lines.length; i++) {
    const row = lines[i];
    if (!safe(row) || !/^\+\s*\[.*\],?$/.test(row)) break;
    if (/^\+\s*\[\s*['"]/.test(row)) {
      return `Added test input (${path})\n+${head}|${lines[index].slice(1).trim()}\n+${head + 1}|${call.slice(1).trim()}\n+${head + i - index}|${row.slice(1).trim()}\n`;
    }
  }
  return "";
}

// Cite both sides when a new fallback still includes the previous value.
// Stop on a scope boundary or context line, even inside the same hunk.
function fallback(path: string, lines: string[], index: number, base: number, head: number): string {
  const prior = /^-(\s*)(const [\w$]+ = )([^;{}]+);$/.exec(lines[index]);
  if (!prior) return "";
  for (let i = index + 1; i <= index + 5 && i < lines.length; i++) {
    const row = lines[i];
    if (!safe(row) || !row.startsWith("+" + prior[1])) break;
    const body = row.slice(prior[1].length + 1);
    const operands = body.slice(prior[2].length).replace(/;$/, "").split(/\s*\?\?\s*/);
    if (body.startsWith(prior[2]) && operands.length > 1 && operands.includes(prior[3])) {
      const next = lines[i + 1];
      const start = head + i - index - 1;
      const note = `Check fallback values (${path})\n-${base}|${lines[index].slice(1).trim()}\n+${start}|${row.slice(1).trim()}\n`;
      if (row.endsWith(";")) return note;
      if (next && safe(next) && /^\+\s*\?\?.*;$/.test(next)) return note + `+${start + 1}|${next.slice(1).trim()}\n`;
    }
    if (!body.startsWith("//") && !/^const [\w$]+ = [^;]+;$/.test(body)) break;
  }
  return "";
}

export function outcomeContext(files: Source[], room: number): string {
  if (room < 90) return "";
  let order = "", failure = "", guard = "", value = "", example = "";
  let sourceBudget = 12_000, testBudget = 2_000;
  outer: for (const file of files) {
    if (file.previousPath || !["source", "test"].includes(file.kind) || !/^[\w./-]{1,140}\.[cm]?[jt]sx?$/.test(file.path)) continue;
    for (const hunk of file.hunks.normal) {
      let base = hunk.oldStart, head = hunk.newStart;
      let exit = "";
      for (const [index, line] of hunk.lines.entries()) {
        if (order && failure && guard && value && example) break outer;
        if (file.kind === "test" ? example || --testBudget < 0 : --sourceBudget < 0) continue outer;
        const text = line.slice(1, 181).trim();
        if (file.kind === "test") {
          if (!example && safe(line) && /^\+\s*(?:it|test)\(['"].+['"],\s*\(\)\s*=>\s*\{$/.test(line)) {
            example = tableExample(file.path, hunk.lines, index, head);
          }
          if (!line.startsWith("-")) head++;
          continue;
        }
        // A hunk can span adjacent functions. Only pair a contiguous replacement.
        if (!/^[+-]/.test(line) || /^(?:}|(?:export\s+)?(?:async\s+)?function\b)/.test(text)) exit = "";
        if (safe(line)) {
          if (line.startsWith("-") && /^if\s*\(.*\)\s*(?:return|throw)\b/.test(text)) {
            exit = `-${base}|${text}`;
            if (!guard && /\.(?:length|size)\s*(?:[<>]=?|[!=]==?)\s*[\w$]+\.(?:length|size)\b.*\)\s*return\s+(?:false|null)\s*;?$/.test(text)) {
              guard = `Recheck inputs excluded at base (${file.path})\n${exit}\n`;
            }
          }
          if (!value && line.startsWith("-")) value = fallback(file.path, hunk.lines, index, base, head);
          if (line.startsWith("+")) {
            if (!failure && exit && /^(?:if\s*\([^;{}]*\)\s*)?[A-Za-z_$][\w$]*\.(?:set|push|add)\(/.test(text)) {
              failure = `Check what callers receive if one item fails, including other items and retries (${file.path})\n${exit}\n+${head}|${text}\n`;
              if (guard === `Recheck inputs excluded at base (${file.path})\n${exit}\n`) guard = "";
              const next = hunk.lines[index + 1];
              if (next && safe(next) && /^\+\s*else\s+[\w$]+\.(?:set|push|add)\(/.test(next)) failure += `+${head + 1}|${next.slice(1).trim()}\n`;
            }
            const append = appendTo(text);
            if (!order && append && index > 0 && index + 1 < hunk.lines.length) {
              const adjacent = [hunk.lines[index - 1], hunk.lines[index + 1]];
              if (adjacent.every(s => s.startsWith(" ") && s.length <= 105 && safe(s)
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
  for (const candidate of [order, failure, guard, value, example]) {
    if (Buffer.byteLength(note + candidate) <= room) note += candidate;
  }
  return note;
}
