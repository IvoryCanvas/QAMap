import test from "node:test";
import assert from "node:assert/strict";
import { outcomeContext } from "../dist/qa-brief-outcomes.js";

function file(lines, kind = "source", path = "src/buffer.mjs") {
  return { kind, path, hunks: { normal: [{ lines, oldStart: 9, newStart: 13 }] } };
}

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
