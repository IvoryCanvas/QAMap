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
  assert.equal(outcomeContext([file([exit, "+  const record = (x) => {", write])], 500), "");
  const guarded = file([exit, "+  if (fatal(x)) return null;", write]);
  assert.match(outcomeContext([guarded], 500), /-9\|if .*\n\+13\|if \(fatal\(x\)\) return null;\n\+14\|if .*errors.set/);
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

test("an added table input is not evidence of the previous result", () => {
  const rows = [
    "+test('checks the response body', () => {",
    "+  checkRows([",
    "+    ['café', 200],",
    "+  ]);",
    "+});",
  ];
  assert.equal(outcomeContext([file(rows, "test", "test/http.test.ts")], 800), "");
});

const caller = [
  "-  const receipt = await store.save(records);",
  "-  if (!receipt) return 'échec';",
  "-  return receipt.ids;",
];
const attempts = [
  "+  let queue = records;",
  "+  for (let retry = 1; retry <= limit; retry++) {",
  "+    if (expired()) return null;",
  "+    const rejected = await store.save(queue);",
  "+    if (!rejected.length || offline) return saved;",
  "+    queue = rejected;",
  "+  }",
];

test("a caller's immediate fallback and replacement retry gates take priority as a complete comparison", () => {
  const sample = file([" async function save(records) {", ...caller, ...attempts, " }"]);
  const note = outcomeContext([sample], 800);
  assert.match(note, /Does the caller retry or return immediately\? What reaches the user after the last attempt\?/);
  assert.match(note, /src\/buffer\.mjs\)\n-10\|const receipt = await store.save\(records\);\n-11\|if \(!receipt\) return 'échec';/);
  assert.match(note, /\+14\|let queue = records;\n\+15\|for \(let retry = 1; retry <= limit; retry\+\+\) \{\n\+16\|if \(expired\(\)\) return null;/);
  assert.match(note, /\+17\|const rejected = await store.save\(queue\);\n\+18\|if \(!rejected.length \|\| offline\) return saved;\n\+19\|queue = rejected;/);
  const room = Buffer.byteLength(note);
  const other = file(["-  if (ids.length < rows.length) return false;"]);
  assert.equal(outcomeContext([other, sample], room), note);
  assert.equal(outcomeContext([sample], room - 1), "");
});

test("a retry example inside a visible block comment is not evidence of a caller change", () => {
  const changed = [...caller, ...attempts];
  const example = [" /* old example", ...changed, " */"];
  assert.equal(outcomeContext([file(example)], 800), "");
  assert.match(outcomeContext([file([...example, ...changed])], 800), /-14\|const receipt/);
  assert.match(outcomeContext([file([" const glob = 'src/*';", ...changed])], 800), /-10\|const receipt/);
});

test("retry gates require one contiguous replacement in a single scope and a guard on the call result", () => {
  const before = file(caller), after = file(attempts);
  assert.equal(outcomeContext([before, after], 800), "");
  assert.equal(outcomeContext([{ ...before, hunks: { normal: [...before.hunks.normal, ...after.hunks.normal] } }], 800), "");
  for (const rows of [
    [caller[0], "-  if (!other) return null;", ...attempts],
    [...caller, "   reset();", ...attempts],
    [...caller, "-}", "+function another() {", ...attempts],
    [...caller, "+  const run = () => {", ...attempts],
    [...caller, ...attempts.slice(0, -1)],
    [...caller, ...attempts.slice(0, 2), "+    doWork();", "+  }"],
    [...caller, ...attempts.slice(0, 2), "+    if (ready) {", "+      if (ok) return data;", "+    }", "+  }"],
    [...caller, ...attempts.slice(0, 2), "+    // if (ok) return data;", "+  }"],
    [...caller, ...attempts.slice(0, 2), "+    /*", "+    if (ok) return data;", "+    */", "+  }"],
    [...caller, ...attempts.slice(0, 2), "+    if (ok) return 'unsafe\x1b';", "+  }"],
    [...caller, ...attempts.slice(0, 2), ...Array(32).fill("+    work();"), ...attempts.slice(2)],
    [...Array(11_995).fill(" // other"), ...caller, ...attempts],
  ]) assert.equal(outcomeContext([file(rows)], 800), "");
});
