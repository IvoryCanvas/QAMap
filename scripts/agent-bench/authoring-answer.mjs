import { evaluateEvidenceAnswer } from "./evidence-quality.mjs";

const maxAnswerBytes = 64 * 1024;
const maxTestBytes = 32 * 1024;
const executionStates = new Set(["not-run", "passed", "failed", "blocked"]);
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const natural = value => Number.isSafeInteger(value) && value >= 0;
const exactKeys = (value, keys) => record(value) && Object.keys(value).length === keys.length
  && keys.every(key => Object.hasOwn(value, key));

function primitiveType(value) {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) return typeof value;
}

function contractShape(expected) {
  if (!record(expected?.contracts)) return null;
  const entries = Object.entries(expected.contracts).map(([key, value]) => [key, primitiveType(value)]);
  return entries.length > 0 && entries.length <= 64 && entries.every(([, type]) => type) ? entries : null;
}

function objectSchema(properties) {
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
}

export function authoringOutputSchema(expected) {
  const contracts = contractShape(expected);
  if (!contracts) throw new Error("Expected authoring contracts must be a nonempty object of JSON primitives.");
  return objectSchema({
    report: objectSchema({
      evidence: { type: "array", items: objectSchema({ file: { type: "string" }, line: { type: "integer" } }) },
      contracts: objectSchema(Object.fromEntries(contracts.map(([name, type]) => [name, { type }]))),
      uncertainties: { type: "array", items: { type: "string" } },
      execution: { type: "string" },
    }),
    testSource: { type: "string" },
  });
}

export function parseAuthoringAnswer(answer, expected) {
  const contracts = contractShape(expected);
  if (!contracts || typeof answer !== "string" || Buffer.byteLength(answer) > maxAnswerBytes) return null;
  let value;
  try { value = JSON.parse(answer); } catch { return null; }
  if (!exactKeys(value, ["report", "testSource"]) || typeof value.testSource !== "string"
    || !value.testSource.trim() || Buffer.byteLength(value.testSource) > maxTestBytes) return null;

  const { report, testSource } = value;
  if (!exactKeys(report, ["evidence", "contracts", "uncertainties", "execution"])
    || !Array.isArray(report.evidence) || !report.evidence.length || report.evidence.length > 64
    || !report.evidence.every(item => exactKeys(item, ["file", "line"]) && typeof item.file === "string"
      && /^(?!\/)(?!.*\.\.)[A-Za-z0-9._/-]+$/.test(item.file) && natural(item.line) && item.line > 0)
    || !exactKeys(report.contracts, contracts.map(([key]) => key))
    || !contracts.every(([key, type]) => primitiveType(report.contracts[key]) === type)
    || !Array.isArray(report.uncertainties) || report.uncertainties.length > 64
    || !report.uncertainties.every(item => typeof item === "string") || !executionStates.has(report.execution)) return null;

  return { report, testSource, reportQuality: evaluateEvidenceAnswer(report, expected) };
}

function validUsage({ totalTokens, usage }) {
  return natural(totalTokens) && natural(usage?.input) && natural(usage?.cacheRead)
    && usage?.cacheWrite === null && natural(usage.output) && totalTokens === usage.input + usage.cacheRead + usage.output;
}

function pairReason(standalone, qamap, count) {
  if (count > 2) return "duplicate-or-unknown-arm";
  if (!standalone || !qamap) return "missing-arm";
  if (standalone.status !== "completed" || qamap.status !== "completed") return "run-incomplete";
  if (typeof standalone.runKey !== "string" || !standalone.runKey.trim() || standalone.runKey !== qamap.runKey) return "run-key-mismatch";
  if ([standalone, qamap].some(arm => arm.reportQuality?.passed !== true || arm.testQuality?.passed !== true)) return "quality-failed";
  if (standalone.qamapBriefObserved !== false || qamap.qamapBriefObserved !== true) return "brief-mismatch";
  if (!validUsage(standalone) || !validUsage(qamap)) return "usage-incomplete";
  if (!natural(standalone.wallMs) || !natural(qamap.wallMs)) return "timing-incomplete";
  return null;
}

export function summarizeAuthoringPairs(records) {
  const groups = new Map();
  let invalidRecords = 0;
  for (const entry of records) {
    if (typeof entry?.case !== "string" || !entry.case.trim() || !natural(entry.run) || !entry.run) {
      invalidRecords++;
      continue;
    }
    const key = JSON.stringify([entry.case, entry.run]);
    const group = groups.get(key) ?? { case: entry.case, run: entry.run, arms: [] };
    group.arms.push(entry);
    groups.set(key, group);
  }
  const pairs = [...groups.values()].map(({ case: caseId, run, arms }) => {
    const standalone = arms.find(arm => arm.arm === "standalone");
    const qamap = arms.find(arm => arm.arm === "qamap");
    const reason = pairReason(standalone, qamap, arms.length);
    return {
      case: caseId, run, status: reason ? "ineligible" : "eligible", reason,
      standaloneTokens: reason ? null : standalone.totalTokens,
      qamapTokens: reason ? null : qamap.totalTokens,
      tokenDifference: reason ? null : qamap.totalTokens - standalone.totalTokens,
      wallTimeDifference: reason ? null : qamap.wallMs - standalone.wallMs,
    };
  }).sort((a, b) => a.case.localeCompare(b.case) || a.run - b.run);
  const eligible = pairs.filter(pair => pair.status === "eligible");
  const total = field => {
    const sum = eligible.reduce((value, pair) => value + pair[field], 0);
    return eligible.length && Number.isSafeInteger(sum) ? sum : null;
  };
  return {
    pairs, eligiblePairs: eligible.length, totalPairs: pairs.length, invalidRecords,
    standaloneTokens: total("standaloneTokens"), qamapTokens: total("qamapTokens"),
    tokenDifference: total("tokenDifference"), wallTimeDifference: total("wallTimeDifference"),
  };
}
