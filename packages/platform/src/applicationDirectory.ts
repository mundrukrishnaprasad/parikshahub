import { env } from "./config.js";

/**
 * The applications service owns candidate identity and contact data. Other
 * services use this small internal directory instead of reading the
 * applications tables. The read is deliberately narrow: only the fields the
 * caller needs, never the fee ledger or another candidate's data.
 */
export interface DirectoryApplication {
  id: string;
  applicantId: string;
  name: string;
  dateOfBirth: string;
  phone: string;
  email: string;
  category: string;
  districtPreferences: string[];
  accessibility: string;
  shiftId: string | null;
  photoVersion: number;
  feeStatus: string;
  submittedAt: string;
}

export interface DirectoryPayment {
  id: string;
  applicationId: string;
  gatewayPaymentId: string;
  purpose: string;
  amountPaise: number;
  status: string;
}

interface Page<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

const PAGE_SIZE = 5_000;

async function directoryGet<T>(path: string): Promise<{ status: number; body?: T }> {
  const response = await fetch(`${env.APPLICATIONS_URL}${path}`, {
    headers: {
      "x-internal-token": env.INTERNAL_TOKEN
    },
    signal: AbortSignal.timeout(30_000)
  });
  const text = await response.text();
  let body: T | undefined;
  if (text) {
    try {
      body = JSON.parse(text) as T;
    } catch {
      body = undefined;
    }
  }
  if (response.status === 404) {
    return { status: 404 };
  }
  if (!response.ok) {
    throw new Error(
      `Applications directory ${path} returned ${response.status}: ${text}`
    );
  }
  return { status: response.status, ...(body !== undefined ? { body } : {}) };
}

export async function getApplication(
  applicationId: string
): Promise<DirectoryApplication | null> {
  const result = await directoryGet<DirectoryApplication>(
    `/internal/applications/${encodeURIComponent(applicationId)}`
  );
  return result.body ?? null;
}

export async function getApplicationsByIds(
  applicationIds: readonly string[]
): Promise<DirectoryApplication[]> {
  const unique = [...new Set(applicationIds)];
  const items: DirectoryApplication[] = [];
  for (let offset = 0; offset < unique.length; offset += PAGE_SIZE) {
    const chunk = unique.slice(offset, offset + PAGE_SIZE);
    const query = new URLSearchParams({
      ids: chunk.join(","),
      pageSize: String(PAGE_SIZE)
    });
    const result = await directoryGet<Page<DirectoryApplication>>(
      `/internal/applications?${query.toString()}`
    );
    if (result.body) {
      items.push(...result.body.items);
    }
  }
  return items;
}

export async function listApplicationIds(): Promise<string[]> {
  const ids: string[] = [];
  for (let page = 1; ; page += 1) {
    const query = new URLSearchParams({
      page: String(page),
      pageSize: String(PAGE_SIZE)
    });
    const result = await directoryGet<Page<string>>(
      `/internal/applications/ids?${query.toString()}`
    );
    const items = result.body?.items ?? [];
    ids.push(...items);
    if (items.length < PAGE_SIZE) {
      break;
    }
  }
  return ids;
}

export async function listApplicationsForShift(
  shiftId: string,
  feeStatuses: readonly string[]
): Promise<DirectoryApplication[]> {
  const items: DirectoryApplication[] = [];
  for (let page = 1; ; page += 1) {
    const query = new URLSearchParams({
      shiftId,
      feeStatus: feeStatuses.join(","),
      page: String(page),
      pageSize: String(PAGE_SIZE)
    });
    const result = await directoryGet<Page<DirectoryApplication>>(
      `/internal/applications?${query.toString()}`
    );
    const pageItems = result.body?.items ?? [];
    items.push(...pageItems);
    if (pageItems.length < PAGE_SIZE) {
      break;
    }
  }
  return items;
}

export async function getPayment(
  paymentId: string
): Promise<DirectoryPayment | null> {
  const result = await directoryGet<DirectoryPayment>(
    `/internal/payments/${encodeURIComponent(paymentId)}`
  );
  return result.body ?? null;
}
