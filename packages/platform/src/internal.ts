import { env } from "./config.js";

export interface InternalRequestOptions {
  method?: "GET" | "POST";
  body?: unknown;
  timeoutMs?: number;
  correlationId?: string;
}

/**
 * Service-to-service calls use a private token and carry the correlation id.
 * They are deliberately small: a call that cannot complete throws, letting the
 * queue retry it rather than silently swallowing the failure.
 */
export async function internalJson<T>(
  baseUrl: string,
  path: string,
  options: InternalRequestOptions = {}
): Promise<T> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? "POST",
    headers: {
      "content-type": "application/json",
      "x-internal-token": env.INTERNAL_TOKEN,
      ...(options.correlationId
        ? { "x-correlation-id": options.correlationId }
        : {})
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    signal: AbortSignal.timeout(options.timeoutMs ?? 30_000)
  });
  const text = await response.text();
  const parsed = (text ? JSON.parse(text) : {}) as T;
  if (!response.ok) {
    const errorBody = parsed as unknown as { message?: string };
    throw new Error(
      `${options.method ?? "POST"} ${baseUrl}${path} failed (${response.status}): ${
        errorBody.message ?? text
      }`
    );
  }
  return parsed;
}

export function serviceUrl(name: "applications" | "exam" | "scoring" | "notifications" | "simulator"): string {
  switch (name) {
    case "applications":
      return env.APPLICATIONS_URL;
    case "exam":
      return env.EXAM_URL;
    case "scoring":
      return env.SCORING_URL;
    case "notifications":
      return env.NOTIFICATIONS_URL;
    case "simulator":
      return env.SIMULATOR_URL;
  }
}
