// The test-selection eval's outcome grader: each agent trial's final change, from a round's
// results, checked whole in a sandbox, as ctrl check --all would, so narrow testing that let a
// breakage through fails the trial. Run by hand on the Mac after a round, with Docker:
//
//   node evals/test-selection/correct.ts <label>
//
// It adds stillCorrect and the full check's exit and time to results/<label>/round/results.json.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkPatch, prepareStore } from "./reference.ts";

const here = dirname(fileURLToPath(import.meta.url));
const label = process.argv[2];
if (!label) {
  console.error("Usage: node evals/test-selection/correct.ts <label>");
  process.exit(2);
}
const dir = join(here, "results", label, "round");
const file = join(dir, "results.json");
const round = JSON.parse(readFileSync(file, "utf8")) as {
  base: string;
  results: { issue: string; end: string; changedFiles?: string[] }[];
};
prepareStore();
for (const result of round.results) {
  if (!result.changedFiles?.length) {
    Object.assign(result, { stillCorrect: null, fullCheck: "no change to check" });
    console.log(`${result.issue}: no change to check`);
    continue;
  }
  const checked = checkPatch(
    join(dir, `${result.issue}.patch`),
    round.base,
    join(dir, `${result.issue}.full`),
    false,
  );
  Object.assign(result, {
    stillCorrect: checked.exit === 0,
    fullCheck: {
      exit: checked.exit,
      seconds: checked.seconds,
      files: Object.keys(checked.ran).length,
    },
  });
  console.log(
    `${result.issue}: ${checked.exit === 0 ? "passes" : "FAILS"} the whole check (${Math.round(checked.seconds)} s)`,
  );
  writeFileSync(file, `${JSON.stringify(round, null, 2)}\n`);
}
writeFileSync(file, `${JSON.stringify(round, null, 2)}\n`);
