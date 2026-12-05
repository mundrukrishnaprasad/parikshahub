const TOKEN_KEY = "parikshahub.token";
const USER_KEY = "parikshahub.user";

export type Role =
  | "candidate"
  | "finance"
  | "controller"
  | "scanner"
  | "expert"
  | "department"
  | "admin";

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  departmentId?: string | null;
  centreId?: string | null;
}

export interface FeePayment {
  [key: string]: unknown;
  id: string;
  applicationId: string;
  gatewayPaymentId: string;
  purpose: string;
  amountPaise: number;
  status: string;
  receivedAt: string;
}

export interface AllocationSummary {
  centreId: string;
  districtId: string;
  shiftId: string;
  seatNumber: number;
  preferenceRank: number;
}

export interface AdmitCardSummary {
  id: string;
  version: number;
  status: string;
  qrToken?: string | null;
  issuedAt?: string | null;
  centreId?: string;
  shiftId?: string;
}

export interface ObjectionSummary {
  [key: string]: unknown;
  id: string;
  applicationId: string;
  questionId: number;
  shiftId: string;
  status: string;
  filedAt: string;
}

export interface ApplicationRecord {
  id: string;
  applicantId: string;
  name: string;
  dateOfBirth: string;
  phone: string;
  email: string;
  category: string;
  districtPreferences: string[];
  accessibility: string;
  status: string;
  feeStatus: string;
  submittedAt: string;
  payments?: FeePayment[];
  waiver?: { reason: string } | null;
  allocation?: AllocationSummary | null;
  admitCards?: AdmitCardSummary[];
  objections?: ObjectionSummary[];
}

export interface FeeSummary {
  applications: number;
  waivers: number;
  payments: number;
  succeeded: number;
  failed: number;
  examCollectedPaise: number;
  objectionCollectedPaise: number;
  refundedPaise: number;
  netPaise: number;
}

export interface AdminStats {
  applications: number;
  allocations: number;
  admitCards: number;
  sheets: number;
  scores: number;
  resultRevisions: number;
  notifications: number;
  departmentNotifications: number;
  objections: number;
  currentTime: string;
}

export interface ResultRevision {
  [key: string]: unknown;
  revision: number;
  reason: string;
  publishedAt: string;
  announcedAt: string;
  candidateCount: number;
  rows: number;
}

export interface PublicationReadiness {
  ok: boolean;
  blockers: string[];
  expectedSheets: number;
  scoredSheets: number;
  reviewSheets: number;
}

export interface AnswerKeyRecord {
  [key: string]: unknown;
  id: string;
  shiftId: string;
  version: number;
  status: string;
  publishedAt: string;
  reason?: string | null;
}

export interface UploadBatch {
  [key: string]: unknown;
  id: string;
  hubId: string;
  batchId: string;
  total: number;
  startedAt: string;
  completedAt?: string | null;
}

export interface SheetRecord {
  [key: string]: unknown;
  id: string;
  sheetId: string;
  applicationId: string;
  shiftId: string;
  status: string;
  reviewReason?: string | null;
  receivedAt: string;
}

export interface DepartmentRecord {
  [key: string]: unknown;
  id: string;
  name: string;
  endpointUrl: string;
  posts: Array<{ id: string; name: string; vacancyCount: number }>;
}

export interface DepartmentNotification {
  [key: string]: unknown;
  id: string;
  departmentId: string;
  postId: string;
  revision: number;
  status: string;
  attempts: number;
  deliveredAt?: string | null;
  lastError?: string | null;
}

export interface NotificationSummary {
  total: number;
  byStatus: Record<string, number>;
  byChannel: Record<string, number>;
  byTemplate: Record<string, number>;
}

export interface PublicResult {
  revision: number;
  announcedAt: string;
  applicationId: string;
  candidateName: string;
  rank: number;
  normalisedMarks: number;
  rawMarks: number;
  wrong: number;
  shiftId: string;
}

export interface VerificationResult {
  status: string;
  admitCardId?: string;
  version?: number;
  applicationId?: string;
  candidateName?: string;
  centreName?: string;
  centreId?: string;
  shiftId?: string;
  seatNumber?: number | null;
  issuedAt?: string | null;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly details?: unknown;

  constructor(status: number, message: string, code?: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function getStoredUser(): SessionUser | null {
  const raw = localStorage.getItem(USER_KEY);
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as SessionUser;
  } catch {
    return null;
  }
}

export function getStoredSession(): { token: string; user: SessionUser } | null {
  const token = getToken();
  const user = getStoredUser();
  return token && user ? { token, user } : null;
}

export function storeSession(token: string, user: SessionUser): void {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user));
}

export function clearSession(): void {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
}

export async function api<T>(
  path: string,
  options: { method?: string; body?: unknown; token?: string | null } = {}
): Promise<T> {
  const token = options.token ?? getToken();
  const response = await fetch(path, {
    method: options.method ?? "GET",
    headers: {
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {})
  });

  const text = await response.text();
  let payload: unknown;
  try {
    payload = text ? JSON.parse(text) : undefined;
  } catch {
    payload = text;
  }

  if (!response.ok) {
    const shape = (payload ?? {}) as { error?: string; message?: string; details?: unknown };
    throw new ApiError(
      response.status,
      shape.message ?? `Request failed with ${response.status}`,
      shape.error,
      shape.details
    );
  }

  return payload as T;
}

export async function login(email: string, password: string): Promise<{ token: string; user: SessionUser }> {
  const response = await api<{ token: string; user: SessionUser }>("/auth/login", {
    method: "POST",
    body: { email, password },
    token: null
  });
  storeSession(response.token, response.user);
  return response;
}

export function logout(): void {
  clearSession();
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) {
    return "Not available";
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

const inr = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  maximumFractionDigits: 2
});

export function formatMoney(paise: number): string {
  return inr.format(paise / 100);
}

export async function downloadAdmitCard(applicationId: string): Promise<void> {
  const token = getToken();
  const response = await fetch(`/admitcards/${encodeURIComponent(applicationId)}/download`, {
    headers: token ? { authorization: `Bearer ${token}` } : {}
  });
  if (!response.ok) {
    throw new ApiError(response.status, `Admit card download failed with ${response.status}`);
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `admit-card-${applicationId}.pdf`;
  anchor.click();
  URL.revokeObjectURL(url);
}
