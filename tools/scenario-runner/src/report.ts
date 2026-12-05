/**
 * Scenario runner result shapes shared by the memory and HTTP modes.
 *
 * A scenario never throws to the top level: a defect is recorded as a failed
 * check so the runner can finish the remaining scenarios and produce a complete
 * report. That matters because the assessment runs many scenarios in one go.
 */

export interface ScenarioCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface ScenarioOutcome {
  id: number;
  name: string;
  mode: "memory" | "http";
  ok: boolean;
  durationMs: number;
  checks: ScenarioCheck[];
  error?: string;
}

export interface ScenarioDefinition {
  id: number;
  name: string;
  run: (helpers: ScenarioHelpers) => Promise<ScenarioCheck[]> | ScenarioCheck[];
}

export interface ScenarioHelpers {
  /** Every check is evaluated, even when an earlier check failed. */
  expect(name: string, condition: boolean, detail?: string): void;
  expectEqual<T>(name: string, actual: T, expected: T): void;
  snapshot(): ScenarioCheck[];
}

export function createHelpers(): ScenarioHelpers {
  const checks: ScenarioCheck[] = [];
  return {
    expect(name, condition, detail) {
      checks.push({
        name,
        ok: condition,
        ...(detail ? { detail } : {})
      });
    },
    expectEqual(name, actual, expected) {
      const ok = JSON.stringify(actual) === JSON.stringify(expected);
      checks.push({
        name,
        ok,
        ...(ok
          ? {}
          : { detail: `expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}` })
      });
    },
    snapshot() {
      return checks;
    }
  };
}

export async function executeScenario(
  definition: ScenarioDefinition,
  mode: "memory" | "http"
): Promise<ScenarioOutcome> {
  const helpers = createHelpers();
  const started = Date.now();
  let error: string | undefined;
  try {
    await definition.run(helpers);
  } catch (caught) {
    error = caught instanceof Error ? caught.stack ?? caught.message : String(caught);
  }
  const checks = helpers.snapshot();
  return {
    id: definition.id,
    name: definition.name,
    mode,
    ok: !error && checks.length > 0 && checks.every((check) => check.ok),
    durationMs: Date.now() - started,
    checks,
    ...(error ? { error } : {})
  };
}
