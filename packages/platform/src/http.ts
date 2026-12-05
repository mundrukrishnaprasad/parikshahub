import type { NextFunction, Request, RequestHandler, Response } from "express";
import { randomUUID } from "node:crypto";
import { withCorrelation } from "@parikshahub/bus";

export interface RequestWithCorrelation extends Request {
  correlationId?: string;
}

export function correlationMiddleware(): RequestHandler {
  return (request: RequestWithCorrelation, response: Response, next: NextFunction) => {
    const correlationId =
      request.header("x-correlation-id") ?? `corr_${randomUUID()}`;
    request.correlationId = correlationId;
    response.setHeader("x-correlation-id", correlationId);
    withCorrelation(correlationId, next);
  };
}

export function correlationIdOf(request: Request): string {
  return (request as RequestWithCorrelation).correlationId ?? randomUUID();
}

export function asyncHandler(
  handler: (request: Request, response: Response, next: NextFunction) => Promise<unknown>
): RequestHandler {
  return (request, response, next) => {
    void Promise.resolve(handler(request, response, next)).catch(next);
  };
}

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function errorHandler(): (
  error: Error,
  request: Request,
  response: Response,
  next: NextFunction
) => void {
  return (error, request, response, _next) => {
    const correlationId = correlationIdOf(request);
    if (error instanceof HttpError) {
      response.status(error.status).json({
        error: error.code,
        message: error.message,
        correlationId,
        ...(error.details ? { details: error.details } : {})
      });
      return;
    }
    console.error(`[http] ${correlationId} unhandled error`, error);
    response.status(500).json({
      error: "internal_error",
      message: "Unexpected error",
      correlationId
    });
  };
}

export function parsePagination(request: Request): { page: number; pageSize: number } {
  const page = Math.max(1, Number(request.query.page ?? 1) || 1);
  const pageSize = Math.min(200, Math.max(1, Number(request.query.pageSize ?? 25) || 25));
  return { page, pageSize };
}

export function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new HttpError(400, "invalid_request", `${field} is required`);
  }
  return value;
}

export function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}
