import { env } from "./config.js";

/**
 * Result rows belong to the scoring service. Notifications and other
 * consumers use this internal read model rather than opening the scoring
 * tables directly.
 */
export interface ResultRecipientRow {
  applicationId: string;
  rank: number;
}

interface RecipientPage {
  items: string[];
  total: number;
  page: number;
  pageSize: number;
}

const PAGE_SIZE = 5_000;

async function scoringGet<T>(path: string): Promise<T> {
  const response = await fetch(`${env.SCORING_URL}${path}`, {
    headers: {
      "x-internal-token": env.INTERNAL_TOKEN
    },
    signal: AbortSignal.timeout(30_000)
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `Scoring directory ${path} returned ${response.status}: ${text}`
    );
  }
  return JSON.parse(text) as T;
}

export async function listResultRecipients(revision: number): Promise<string[]> {
  const applicationIds: string[] = [];
  for (let page = 1; ; page += 1) {
    const query = new URLSearchParams({
      page: String(page),
      pageSize: String(PAGE_SIZE)
    });
    const result = await scoringGet<RecipientPage>(
      `/internal/results/${revision}/recipients?${query.toString()}`
    );
    applicationIds.push(...result.items);
    if (result.items.length < PAGE_SIZE) {
      break;
    }
  }
  return applicationIds;
}

export async function listTopResultRows(
  revision: number,
  limit = 200
): Promise<ResultRecipientRow[]> {
  const query = new URLSearchParams({ limit: String(limit) });
  const result = await scoringGet<{
    items: ResultRecipientRow[];
    total: number;
  }>(`/internal/results/${revision}/top?${query.toString()}`);
  return result.items;
}
