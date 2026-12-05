/**
 * Scenario runner CLI.
 *
 * Usage:
 *   npm run scenario -- --mode=memory
 *   npm run scenario -- --mode=http
 *   npm run scenario -- --mode=all
 *   npm run scenario -- --mode=memory --scenario=7
 *
 * Exit code is non-zero when any scenario fails, which makes the runner usable
 * from CI and from the assessment's "run through your scenario runner" step.
 */

import { memoryScenarios } from "./memory.js";
import { executeScenario, type ScenarioOutcome } from "./report.js";

type Mode = "memory" | "http" | "all";

function parseArgs(argv: readonly string[]): { mode: Mode; only?: number } {
  let mode: Mode = "memory";
  let only: number | undefined;
  for (const argument of argv) {
    if (argument.startsWith("--mode=")) {
      const value = argument.slice("--mode=".length);
      if (value === "memory" || value === "http" || value === "all") {
        mode = value;
      } else {
        throw new Error(`Unknown mode ${value}. Use memory, http or all.`);
      }
    } else if (argument.startsWith("--scenario=")) {
      const value = Number(argument.slice("--scenario=".length));
      if (!Number.isInteger(value) || value < 1) {
        throw new Error("--scenario must be a positive integer");
      }
      only = value;
    } else if (argument === "--help" || argument === "-h") {
      console.log("Usage: npm run scenario -- [--mode=memory|http|all] [--scenario=N]");
      process.exit(0);
    }
  }
  return { mode, only };
}

function render(outcome: ScenarioOutcome): string {
  const lines: string[] = [];
  const marker = outcome.ok ? "PASS" : "FAIL";
  lines.push(
    `${marker}  #${String(outcome.id).padStart(2, "0")}  ${outcome.name}  (${outcome.durationMs}ms, ${outcome.mode})`
  );
  if (outcome.error) {
    lines.push(`      error: ${outcome.error.split("\n")[0]}`);
  }
  for (const check of outcome.checks) {
    if (!check.ok) {
      lines.push(`      x ${check.name}${check.detail ? ` - ${check.detail}` : ""}`);
    }
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  const { mode, only } = parseArgs(process.argv.slice(2));
  const outcomes: ScenarioOutcome[] = [];

  if (mode === "memory" || mode === "all") {
    for (const scenario of memoryScenarios) {
      if (only !== undefined && scenario.id !== only) {
        continue;
      }
      outcomes.push(await executeScenario(scenario, "memory"));
    }
  }

  if (mode === "http" || mode === "all") {
    const { httpScenarios } = await import("./http.js");
    for (const scenario of httpScenarios) {
      if (only !== undefined && scenario.id !== only) {
        continue;
      }
      outcomes.push(await executeScenario(scenario, "http"));
    }
  }

  if (outcomes.length === 0) {
    console.error("No scenarios matched the requested filter.");
    process.exit(1);
  }

  outcomes.sort((left, right) => left.id - right.id);

  console.log("");
  for (const outcome of outcomes) {
    console.log(render(outcome));
  }

  const passed = outcomes.filter((outcome) => outcome.ok).length;
  const failed = outcomes.length - passed;
  const totalChecks = outcomes.reduce((sum, outcome) => sum + outcome.checks.length, 0);
  const failedChecks = outcomes.reduce(
    (sum, outcome) => sum + outcome.checks.filter((check) => !check.ok).length,
    0
  );

  console.log("");
  console.log(
    `Scenarios: ${passed}/${outcomes.length} passed, ${failed} failed. Checks: ${
      totalChecks - failedChecks
    }/${totalChecks} passed.`
  );

  const report = {
    generatedAt: new Date().toISOString(),
    mode,
    passed,
    failed,
    outcomes
  };
  const { mkdir, writeFile } = await import("node:fs/promises");
  const { dirname, resolve } = await import("node:path");
  const reportPath = resolve(process.cwd(), "scenario-report.json");
  await mkdir(dirname(reportPath), { recursive: true });
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(`Report written to ${reportPath}`);

  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
