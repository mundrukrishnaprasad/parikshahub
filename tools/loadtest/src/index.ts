/**
 * Public result lookup load test.
 *
 * The assessment asks for p50/p95/p99 latency and throughput on the public
 * result path. This tool drives the real gateway and measures only the public
 * endpoint, never an internal shortcut.
 *
 * Usage:
 *   npm run loadtest
 *   npm run loadtest -- --concurrency=40 --duration=20 --applications=90
 *   npm run loadtest -- --base=http://127.0.0.1:4000 --json=loadtest-report.json
 *
 * The seeded result window is deliberately in the future, so the tool briefly
 * moves the shared clock to the announced minute, measures, then restores the
 * original clock even when the run fails.
 */

import { writeFile } from "node:fs/promises";

interface Options {
  baseUrl: string;
  applications: number;
  concurrency: number;
  durationMs: number;
  warmupMs: number;
  jsonPath: string;
}

interface Percentiles {
  min: number;
  mean: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

interface LoadReport {
  baseUrl: string;
  endpoint: string;
  applications: number;
  concurrency: number;
  durationMs: number;
  requests: number;
  successes: number;
  errors: number;
  requestsPerSecond: number;
  statuses: Record<string, number>;
  latencyMs: Percentiles;
  startedAt: string;
  finishedAt: string;
}

const DEMO_ADMIN = "admin@parikshahub.local";
const DEMO_PASSWORD = process.env.DEMO_PASSWORD ?? "pariksha123";

function parseArgs(argv: readonly string[]): Options {
  const options: Options = {
    baseUrl: "http://127.0.0.1:4000",
    applications: 90,
    concurrency: 20,
    durationMs: 10_000,
    warmupMs: 1_000,
    jsonPath: "loadtest-report.json"
  };

  for (const argument of argv) {
    const [flag, raw] = argument.split("=", 2);
    const value = raw ?? "";
    switch (flag) {
      case "--base":
        options.baseUrl = value.replace(/\/$/, "");
        break;
      case "--applications": {
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new Error("--applications must be a positive integer");
        }
        options.applications = parsed;
        break;
      }
      case "--concurrency": {
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new Error("--concurrency must be a positive integer");
        }
        options.concurrency = parsed;
        break;
      }
      case "--duration": {
        const parsed = Number(value);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error("--duration is seconds and must be positive");
        }
        options.durationMs = Math.round(parsed * 1_000);
        break;
      }
      case "--warmup": {
        const parsed = Number(value);
        if (!Number.isFinite(parsed) || parsed < 0) {
          throw new Error("--warmup is seconds and cannot be negative");
        }
        options.warmupMs = Math.round(parsed * 1_000);
        break;
      }
      case "--json":
        options.jsonPath = value;
        break;
      case "--help":
      case "-h":
        console.log(
          "Usage: npm run loadtest -- [--base=URL] [--applications=N] [--concurrency=N] [--duration=SECONDS] [--warmup=SECONDS] [--json=PATH]"
        );
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown argument ${argument}`);
    }
  }

  return options;
}

async function login(baseUrl: string): Promise<string> {
  const response = await fetch(`${baseUrl}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: DEMO_ADMIN, password: DEMO_PASSWORD })
  });
  if (!response.ok) {
    throw new Error(`Admin login failed with ${response.status}`);
  }
  const body = (await response.json()) as { token?: string };
  if (!body.token) {
    throw new Error("Admin login returned no token");
  }
  return body.token;
}

async function adminJson<T>(
  baseUrl: string,
  path: string,
  token: string,
  init: { method?: string; body?: unknown } = {}
): Promise<T> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: init.method ?? "GET",
    headers: {
      authorization: `Bearer ${token}`,
      ...(init.body ? { "content-type": "application/json" } : {})
    },
    ...(init.body ? { body: JSON.stringify(init.body) } : {})
  });
  if (!response.ok) {
    throw new Error(`${path} failed with ${response.status}`);
  }
  return (await response.json()) as T;
}

/**
 * Results are only public after the announced minute. Move the clock just past
 * it, and report the previous value so the caller can restore it.
 */
async function announceResults(
  baseUrl: string,
  token: string
): Promise<{ restore: boolean; previousTime: string }> {
  const clock = await adminJson<{ currentTime: string }>(baseUrl, "/admin/clock", token);
  const revisions = await adminJson<{ items: Array<{ announcedAt: string }> }>(
    baseUrl,
    "/admin/revisions",
    token
  );
  const announcedAt = revisions.items[0]?.announcedAt;
  if (!announcedAt) {
    throw new Error("No published result revision exists to load test");
  }

  const target = new Date(announcedAt).getTime() + 60_000;
  if (new Date(clock.currentTime).getTime() >= target) {
    return { restore: false, previousTime: clock.currentTime };
  }

  await adminJson(baseUrl, "/admin/clock", token, {
    method: "POST",
    body: { time: new Date(target).toISOString() }
  });
  return { restore: true, previousTime: clock.currentTime };
}

/**
 * Public lookup requires the candidate's date of birth. Read the seeded
 * applications once through an authenticated staff route, then keep the hot
 * loop on the public endpoint only.
 */
async function loadDatesOfBirth(
  baseUrl: string,
  token: string
): Promise<Map<string, string>> {
  const page = await adminJson<{
    items: Array<{ id: string; dateOfBirth: string }>;
  }>(baseUrl, "/applications?pageSize=200", token);
  return new Map(
    page.items.map((application) => [
      application.id,
      application.dateOfBirth.slice(0, 10)
    ])
  );
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)
  );
  return sorted[index] ?? 0;
}

function reportLatency(samples: readonly number[]): Percentiles {
  if (samples.length === 0) {
    return { min: 0, mean: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  }
  const sorted = [...samples].sort((left, right) => left - right);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    min: sorted[0] ?? 0,
    mean: total / sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted[sorted.length - 1] ?? 0
  };
}

async function run(options: Options): Promise<LoadReport> {
  const token = await login(options.baseUrl);
  const clockState = await announceResults(options.baseUrl, token);
  let datesOfBirth: Map<string, string>;
  try {
    datesOfBirth = await loadDatesOfBirth(options.baseUrl, token);
  } catch (error) {
    if (clockState.restore) {
      await adminJson(options.baseUrl, "/admin/clock", token, {
        method: "POST",
        body: { time: clockState.previousTime }
      }).catch(() => undefined);
    }
    throw error;
  }
  const applicationIds = Array.from(
    { length: options.applications },
    (_, index) => `app_${String(index + 1).padStart(4, "0")}`
  );
  const missingDob = applicationIds.filter((id) => !datesOfBirth.has(id));
  if (missingDob.length > 0) {
    throw new Error(`No date of birth for ${missingDob[0]}`);
  }

  const samples: number[] = [];
  const statuses: Record<string, number> = {};
  let successes = 0;
  let errors = 0;
  let nextIndex = 0;

  async function oneRequest(applicationId: string): Promise<void> {
    const started = performance.now();
    const dob = datesOfBirth.get(applicationId);
    try {
      const response = await fetch(
        `${options.baseUrl}/public/results/${encodeURIComponent(applicationId)}?dob=${encodeURIComponent(dob ?? "")}`
      );
      const elapsed = performance.now() - started;
      const status = String(response.status);
      statuses[status] = (statuses[status] ?? 0) + 1;
      samples.push(elapsed);
      if (response.status === 200) {
        successes += 1;
      } else {
        errors += 1;
      }
      await response.arrayBuffer();
    } catch {
      samples.push(performance.now() - started);
      statuses["network_error"] = (statuses["network_error"] ?? 0) + 1;
      errors += 1;
    }
  }

  const startedAt = new Date();
  try {
    if (options.warmupMs > 0) {
      const warmupDeadline = Date.now() + options.warmupMs;
      while (Date.now() < warmupDeadline) {
        await oneRequest(applicationIds[nextIndex % applicationIds.length] ?? "app_0001");
        nextIndex += 1;
      }
      samples.length = 0;
      successes = 0;
      errors = 0;
      for (const status of Object.keys(statuses)) {
        delete statuses[status];
      }
    }

    const deadline = Date.now() + options.durationMs;
    await Promise.all(
      Array.from({ length: options.concurrency }, async () => {
        while (Date.now() < deadline) {
          const index = nextIndex;
          nextIndex += 1;
          await oneRequest(applicationIds[index % applicationIds.length] ?? "app_0001");
        }
      })
    );
  } finally {
    if (clockState.restore) {
      await adminJson(options.baseUrl, "/admin/clock", token, {
        method: "POST",
        body: { time: clockState.previousTime }
      }).catch(() => undefined);
    }
  }

  const finishedAt = new Date();
  const seconds = Math.max((finishedAt.getTime() - startedAt.getTime()) / 1_000, 0.001);
  const latencyMs = reportLatency(samples);

  return {
    baseUrl: options.baseUrl,
    endpoint: "/public/results/:applicationId",
    applications: options.applications,
    concurrency: options.concurrency,
    durationMs: options.durationMs,
    requests: samples.length,
    successes,
    errors,
    requestsPerSecond: samples.length / seconds,
    statuses,
    latencyMs,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString()
  };
}

function render(report: LoadReport): string {
  const latency = report.latencyMs;
  const format = (value: number): string => value.toFixed(1);
  return [
    "Public result lookup load test",
    `  endpoint      GET ${report.endpoint}`,
    `  base url      ${report.baseUrl}`,
    `  concurrency   ${report.concurrency}`,
    `  requests      ${report.requests} (${report.successes} ok, ${report.errors} failed)`,
    `  throughput    ${report.requestsPerSecond.toFixed(1)} req/s`,
    `  latency ms    p50 ${format(latency.p50)}  p95 ${format(latency.p95)}  p99 ${format(latency.p99)}`,
    `                min ${format(latency.min)}  mean ${format(latency.mean)}  max ${format(latency.max)}`,
    `  statuses      ${Object.entries(report.statuses)
      .map(([status, count]) => `${status}=${count}`)
      .join(" ")}`
  ].join("\n");
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const report = await run(options);
  console.log("");
  console.log(render(report));
  await writeFile(options.jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(`\nReport written to ${options.jsonPath}`);
  if (report.errors > 0 || report.requests === 0) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
