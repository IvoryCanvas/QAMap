import test from "node:test";
import assert from "node:assert/strict";
import { outcomeContext } from "../dist/qa-brief-outcomes.js";

function file(lines, kind = "source", path = "src/buffer.mjs") {
  return { kind, path, hunks: { normal: [{ lines, oldStart: 9, newStart: 13 }] } };
}

test("large tests cannot hide a source guard or combine it with another file's exit", () => {
  const removed = "-  if (items.length > keys.length) return false;";
  const first = file([removed]);
  const other = file([removed, "+  results.push(value);"], "source", "src/other.js");
  const note = outcomeContext([file(Array(13000).fill("+x"), "test"), first, other], 800);
  assert.match(note, /excluded at base \(src\/buffer.mjs\)/);
  assert.match(note, /one item fails.*src\/other.js/);
  assert.equal(outcomeContext([{ ...other, previousPath: "old.js" }], 800), "");
});

test("an inserted append cites the unchanged neighbours and actual head line in order", () => {
  const rows = ["  if (prefix) text += prefix;", "+  if (code) text += code;", "  if (unit) text += unit;"];
  const note = outcomeContext([file(rows)], 400);
  assert.match(note, /output order in src\/buffer\.mjs \(head\)\n 13\|if \(prefix\).*?\n\+14\|if \(code\).*?\n 15\|if \(unit\)/);
  assert.equal(outcomeContext([file(rows)], Buffer.byteLength(note) - 1), "");
  for (const other of [
    file([" // out.push(a)", "+// out.push(b)", " // out.push(c)"]),
    file([" left.items.push(a)", "+right.items.push(b)", " left.items.push(c)"]),
    file(rows, "test"), file(rows, "source", "unsafe\n.js"),
    file([...rows.slice(0, 2), "  if (unit) other += unit;"]),
    file([rows[0], rows[1] + "\x1b", rows[2]]),
    file([rows[0], rows[1], "-  text += tail;"]),
  ]) assert.equal(outcomeContext([other], 8000), "");
});

test("a removed early exit and a collection write use each revision's line numbers within one hunk", () => {
  const exit = "-  if (!valid(x)) return null;";
  const write = "+  if (!valid(x)) errors.set(x.id, message);";
  const example = file(["  for (const x of xs) {", exit, "+  const message = check(x);", write, "  }"]);
  const note = outcomeContext([example], 800);
  assert.match(note, /other items.*\n-10\|if \(!valid\(x\)\) return null;\n\+15\|if \(!valid\(x\)\) errors\.set/);
  assert.equal(outcomeContext([file([exit]), file([write])], 800), "");
  assert.equal(outcomeContext([file([exit, "+  return 'error';"])], 800), "");
  assert.equal(outcomeContext([file([exit, "+ // errors.set(x.id, message);"])], 500), "");
  assert.equal(outcomeContext([file([exit, " }", " function record(x) {", write])], 500), "");
  assert.equal(outcomeContext([file([exit, "-}", "+function record(x) {", write])], 500), "");
  assert.equal(outcomeContext([example], 70), "");
});

test("a partial brief keeps the original count guard, a new fallback and both collection writes", () => {
  const rows = [
    "-  if (ids.length < rows.length) return false;",
    "   const raw = decode(rows);",
    "-  const code = lookup(raw);",
    "+  const key = normalize(raw);",
    "+  const code = find(key) ?? lookup(raw)",
    "+    ?? defaultCode;",
    "   for (const row of rows) {",
    "-    if (!ready(row)) return null;",
    "+    if (!ready(row)) failed.add(row);",
    "+    else saved.push(row);",
  ];
  const note = outcomeContext([file(rows)], 800);
  assert.match(note, /-9\|if \(ids\.length < rows\.length\) return false;/);
  assert.match(note, /-11\|const code = lookup\(raw\);\n\+15\|const code = find\(key\) \?\? lookup\(raw\)\n\+16\|\?\? defaultCode;/);
  assert.match(note, /-13\|if .*\n\+18\|if .*\n\+19\|else saved.push\(row\);/);
  const old = rows[2], changed = rows[4];
  for (const other of [
    [old, changed], [old, changed, "+    ?? incomplete"],
    [old, "   use(raw);", changed, rows[5]],
    [old, "+}", "+function next() {", changed, rows[5]],
    [old, changed.replace("lookup", "other"), rows[5]],
    [old, changed.replace("code", "other"), rows[5]],
    [old, changed, rows[5] + "\x1b"],
    ["-  if (left.size === right.size) return true;"],
  ]) assert.equal(outcomeContext([file(other)], 800), "");
});

test("an added table example keeps its title, call and literal row together within the byte cap", () => {
  const rows = [
    "-test('old', () => {});",
    "+test('checks the response body', () => {",
    "+  checkRows([",
    "+    [SAMPLE, 404],",
    "+    ['café', 200],",
    "+  ]);",
    "+});",
  ];
  const changes = file(rows, "test", "test/http.test.ts");
  const note = outcomeContext([changes], 800);
  assert.match(note, /test\/http\.test\.ts\)\n\+13\|test\(.*\n\+14\|checkRows\(\[\n\+16\|\['café', 200\],/);
  assert.equal(outcomeContext([changes], Buffer.byteLength(note) - 1), "");
  for (const other of [
    file(rows), file(rows, "test", "bad\u2028name.ts"),
    file([rows[1], rows[2], "+  ]);", rows[4]], "test"),
    file([rows[1], rows[2], "     [SAMPLE, 404],", rows[4]], "test"),
    file([rows[1], rows[2], "+    ['x\x1b', 0],"], "test"),
  ]) assert.equal(outcomeContext([other], 800), "");
});
