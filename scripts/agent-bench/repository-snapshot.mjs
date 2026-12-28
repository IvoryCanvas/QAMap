// Runs in the fixture's isolated environment so the CLI later uses the SAME
// default cache namespace and canonical root. No head analysis is prebuilt.
import { pathToFileURL } from "node:url";

const { buildRepositoryEvidenceIndex } = await import(pathToFileURL(process.argv[2]).href);
let index = await buildRepositoryEvidenceIndex(process.argv[3]);
// A stalled Git inventory can leave no baseline at all. One offline retry
// stays inside the original subprocess timeout and never retries a cache hit.
if (process.argv[4] === "--dry-run" && index.coverage.discovery === "unavailable"
  && index.reuse.status === "unavailable" && index.reuse.storage === "skipped") {
  index = await buildRepositoryEvidenceIndex(process.argv[3]);
}
process.stdout.write(JSON.stringify({ fingerprint: index.coverage.fingerprint,
  indexedFiles: index.coverage.indexedFiles, reuse: index.reuse }));
