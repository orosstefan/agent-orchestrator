// The build-review eval's outcome grader: each trial's final change, from a round's results,
// checked in the runner's sandbox image with its task's hidden tests, then a summary per tier and
// pair. Run by hand on the Mac after a round, with Docker:
//
//   node evals/build-review/correct.ts <label>
//
// It adds correct, the check's exit, and the hidden tests' results to
// results/<label>/round/results.json, and writes results/<label>/round/summary.json.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkInSandbox, checkSmallInSandbox, prepareStore } from "./sandbox.ts";

const here = dirname(fileURLToPath(import.meta.url));

type Result = {
  issue: string;
  tier: "small" | "complex";
  task: string;
  builder: string;
  reviewer: string;
  end: string;
  changedFiles?: string[];
  reviewCount?: number;
  oneRound?: boolean;
  firstReviewPassed?: boolean | null;
  blockingFindings?: number;
  minutes?: number;
  correct?: boolean | null;
};

// Whether the change passes its project's check and every hidden test of its task.
const check = (result: Result, dir: string, complexBase: string) => {
  const patch = join(dir, `${result.issue}.patch`);
  const reports = join(dir, `${result.issue}.check`);
  if (result.tier === "small") {
    const checked = checkSmallInSandbox(result.task, patch, reports);
    return {
      correct: checked.exit === 0 && checked.hidden.failed === 0 && checked.hidden.passed > 0,
      check: { exit: checked.exit, hidden: checked.hidden, failedTests: checked.failedTests },
    };
  }
  const checked = checkInSandbox(result.task, complexBase, patch, reports);
  const failed = checked.hidden.filter((outcome) => !outcome.passed).map((outcome) => outcome.test);
  return {
    correct: checked.exit === 0 && checked.notRun.length === 0 && failed.length === 0,
    check: {
      exit: checked.exit,
      hidden: { passed: checked.hidden.length - failed.length, failed: failed.length },
      failedTests: failed,
      notRun: checked.notRun,
    },
  };
};

const share = (part: number, whole: number) => (whole ? `${part}/${whole}` : "-");
const mean = (values: number[]) =>
  values.length ? Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 10) / 10 : null;

// Per tier and pair: how many runs ended reviewed in one round, how many reviews they took, how
// many blocking findings they raised, and whether their changes are correct.
export const summarize = (results: Result[]) => {
  const groups = new Map<string, Result[]>();
  for (const result of results) {
    const key = `${result.tier} ${result.builder}/${result.reviewer}`;
    groups.set(key, [...(groups.get(key) ?? []), result]);
  }
  return [...groups].map(([group, rows]) => {
    const ran = rows.filter((row) => row.end !== "not dispatched");
    return {
      group,
      runs: ran.length,
      oneRound: share(ran.filter((row) => row.oneRound).length, ran.length),
      firstReviewPassed: share(ran.filter((row) => row.firstReviewPassed).length, ran.length),
      reviewed: share(ran.filter((row) => row.end === "reviewed").length, ran.length),
      atGate: ran.filter((row) => row.end.startsWith("stopped: awaiting_decision")).length,
      timedOut: ran.filter((row) => row.end === "timed out").length,
      meanReviews: mean(ran.map((row) => row.reviewCount ?? 0)),
      maxReviews: Math.max(0, ...ran.map((row) => row.reviewCount ?? 0)),
      blockingFindings: ran.reduce((sum, row) => sum + (row.blockingFindings ?? 0), 0),
      correct: share(ran.filter((row) => row.correct).length, ran.length),
      meanMinutes: mean(ran.map((row) => row.minutes ?? 0)),
    };
  });
};

if (import.meta.main) {
  const label = process.argv[2];
  if (!label) {
    console.error("Usage: node evals/build-review/correct.ts <label>");
    process.exit(2);
  }
  const dir = join(here, "results", label, "round");
  const file = join(dir, "results.json");
  const round = JSON.parse(readFileSync(file, "utf8")) as {
    bases: { complex?: string };
    results: Result[];
  };
  const { complex } = JSON.parse(readFileSync(join(here, "tasks.json"), "utf8")) as {
    complex: { base: string };
  };
  prepareStore();
  for (const result of round.results) {
    if (!result.changedFiles?.length) {
      Object.assign(result, { correct: result.end === "not dispatched" ? null : false });
      console.log(`${result.issue}: no change to check`);
      continue;
    }
    // The complex project's base is the tier's base without its Beads store: the same tree.
    Object.assign(result, check(result, dir, complex.base));
    console.log(
      `${result.issue} ${result.tier}/${result.task}: ${result.correct ? "correct" : "NOT correct"}`,
    );
    writeFileSync(file, `${JSON.stringify(round, null, 2)}\n`);
  }
  writeFileSync(file, `${JSON.stringify(round, null, 2)}\n`);
  const summary = summarize(round.results);
  writeFileSync(join(dir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  console.table(summary);
}
