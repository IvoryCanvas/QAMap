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

// Require the old call and its immediate fallback to be replaced by a
// bounded retry loop. Only quote returns in the body, never a nested scope.
function retryContext(path: string, lines: string[], index: number, base: number, head: number): string {
  const call = /^-(\s*)const ([\w$]+) = (?:await )?[\w$.]+\([^;]*\);$/.exec(lines[index]);
  if (!call) return "";
  const guard = lines[index + 1];
  if (!guard || !safe(guard)) return "";
  const check = /^-(\s*)if\s*\(!([\w$]+)\)\s*return [^;]+;$/.exec(guard);
  if (!check || check[1] !== call[1] || check[2] !== call[2]) return "";

  let start = index + 2;
  if (lines[start]?.startsWith("-" + call[1] + "return ") && safe(lines[start]) && lines[start].endsWith(";")) start++;
  let loop = "", gates = "", indent = "";
  const initial = new Map<string, string>();
  const prefix = "+" + call[1];
  for (let i = start; i < start + 32 && i < lines.length; i++) {
    const row = lines[i];
    if (!safe(row) || !row.startsWith(prefix)) break;
    const body = row.slice(prefix.length);
    const quote = `+${head + i - start}|${body.trim()}\n`;
    if (!loop) {
      const declaration = /^(const|let) ([\w$]+) = [^;]+;$/.exec(body);
      if (declaration) {
        if (declaration[1] === "let") initial.set(declaration[2], quote);
        continue;
      }
      if (!/^for\s*\(let (attempts?|retry|retries|tries) = \d+; \1 <=? [\w$]+; \1(?:\+\+| \+= 1)\) \{$/.test(body)) break;
      loop = quote;
    } else if (body === "}") {
      if (!gates) break;
      return `Trace the first failure on both revisions. Does the caller retry or return immediately? What reaches the user after the last attempt? (${path})\n-${base}|${lines[index].slice(1).trim()}\n-${base + 1}|${guard.slice(1).trim()}\n${loop}${gates}`;
    } else {
      indent ||= /^\s+/.exec(body)?.[0] ?? "";
      if (!indent || !body.startsWith(indent) || /\bfunction\b|=>\s*\{|\/\*/.test(body) || body.split("`").length % 2 === 0) break;
      const statement = body.slice(indent.length);
      if (/^if\s*\(.+\)\s*return [^;]+;$/.test(statement)) {
        const input = /^if\s*\(!?([\w$]+)/.exec(statement)?.[1];
        const previous = lines[i - 1];
        if (input && previous.startsWith(prefix + indent + "const " + input + " = ") && previous.endsWith(";")) {
          gates += `+${head + i - start - 1}|${previous.slice(1).trim()}\n`;
        }
        gates += quote;
      }
      const update = /^([\w$]+) = [^;]+;$/.exec(statement);
      const setup = update && initial.get(update[1]);
      if (gates && setup && lines[i + 1] === prefix + "}") {
        loop = setup + loop;
        gates += quote;
      }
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
  let order = "", failure = "", guard = "", value = "", retry = "";
  let sourceBudget = 12_000;
  outer: for (const file of files) {
    if (file.previousPath || file.kind !== "source" || !/^[\w./-]{1,140}\.[cm]?[jt]sx?$/.test(file.path)) continue;
    for (const hunk of file.hunks.normal) {
      if (sourceBudget <= 0) break outer;
      const lines = hunk.lines.length > sourceBudget ? hunk.lines.slice(0, sourceBudget) : hunk.lines;
      sourceBudget -= lines.length;
      let base = hunk.oldStart, head = hunk.newStart;
      let exit = "";
      // Track visible block-comment boundaries separately on each side.
      // Example code inside a comment must not prompt a retry investigation.
      let baseComment = false, headComment = false;
      for (const [index, line] of lines.entries()) {
        if (order && failure && guard && value && retry) break outer;
        const text = line.slice(1, 181).trim();
        // A hunk can span adjacent functions. Only pair a contiguous replacement.
        if (text.startsWith("/*") || text.includes("*/")) {
          const open = text.startsWith("/*") && !text.includes("*/");
          if (!line.startsWith("+")) baseComment = open;
          if (!line.startsWith("-")) headComment = open;
        }
        const readable = safe(line) && !(line.startsWith("-") ? baseComment : headComment);
        if (!readable || !/^[+-]/.test(line) || /^(?:}|(?:export\s+)?(?:async\s+)?function\b)|\{$/.test(text)) exit = "";
        if (readable) {
          if (line.startsWith("-") && /^if\s*\(.*\)\s*(?:return|throw)\b/.test(text)) {
            exit = `-${base}|${text}`;
            if (!guard && /\.(?:length|size)\s*(?:[<>]=?|[!=]==?)\s*[\w$]+\.(?:length|size)\b.*\)\s*return\s+(?:false|null)\s*;?$/.test(text)) {
              guard = `Recheck inputs excluded at base (${file.path})\n${exit}\n`;
            }
          }
          if (!retry && !headComment && line.startsWith("-")) retry = retryContext(file.path, lines, index, base, head);
          if (!value && !headComment && line.startsWith("-")) value = fallback(file.path, lines, index, base, head);
          if (line.startsWith("+")) {
            if (!failure && exit && /^(?:if\s*\([^;{}]*\)\s*)?[A-Za-z_$][\w$]*\.(?:set|push|add)\(/.test(text)) {
              failure = `Check what callers receive if one item fails, including other items (${file.path})\n${exit}\n`;
              const prior = lines[index - 1];
              if (prior && safe(prior) && /^\+\s*if\s*\(.+\)\s*return [^;]+;$/.test(prior)) {
                failure += `+${head - 1}|${prior.slice(1).trim()}\n`;
              }
              failure += `+${head}|${text}\n`;
              if (guard === `Recheck inputs excluded at base (${file.path})\n${exit}\n`) guard = "";
              const next = lines[index + 1];
              if (next && safe(next) && /^\+\s*else\s+[\w$]+\.(?:set|push|add)\(/.test(next)) failure += `+${head + 1}|${next.slice(1).trim()}\n`;
            }
            const append = appendTo(text);
            if (!order && append && index > 0 && index + 1 < lines.length) {
              const adjacent = [lines[index - 1], lines[index + 1]];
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
  for (const candidate of [retry, order, failure, guard, value]) {
    if (Buffer.byteLength(note + candidate) <= room) note += candidate;
  }
  return note;
}
