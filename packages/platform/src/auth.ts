import { createHmac, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import type { Role } from "@parikshahub/domain";

export interface TokenPayload {
  sub: string;
  role: Role;
  departmentId?: string;
  centreId?: string;
  exp: number;
}

export function hashPassword(password: string): string {
  const salt = randomUUID();
  return `${salt}:${scryptSync(password, salt, 64).toString("hex")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) {
    return false;
  }
  const expected = Buffer.from(hash, "hex");
  const actual = scryptSync(password, salt, 64);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function signToken(
  payload: Omit<TokenPayload, "exp">,
  secret: string,
  ttlSeconds = 8 * 60 * 60
): string {
  const body: TokenPayload = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds
  };
  const encoded = Buffer.from(JSON.stringify(body)).toString("base64url");
  const signature = createHmac("sha256", secret).update(encoded).digest("base64url");
  return `${encoded}.${signature}`;
}

export function verifyToken(token: string, secret: string): TokenPayload | undefined {
  const [encoded, signature] = token.split(".");
  if (!encoded || !signature) {
    return undefined;
  }
  const expected = createHmac("sha256", secret).update(encoded).digest("base64url");
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (
    actualBuffer.length !== expectedBuffer.length ||
    !timingSafeEqual(actualBuffer, expectedBuffer)
  ) {
    return undefined;
  }
  try {
    const payload = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8")
    ) as TokenPayload;
    if (payload.exp < Math.floor(Date.now() / 1000)) {
      return undefined;
    }
    return payload;
  } catch {
    return undefined;
  }
}

export interface AuthenticatedRequest extends Request {
  actor?: TokenPayload;
}

export function authMiddleware(secret: string) {
  return (request: AuthenticatedRequest, response: Response, next: NextFunction): void => {
    const header = request.header("authorization");
    const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
    if (!token) {
      response.status(401).json({ error: "unauthorized", message: "Missing bearer token" });
      return;
    }
    const payload = verifyToken(token, secret);
    if (!payload) {
      response.status(401).json({ error: "unauthorized", message: "Invalid or expired token" });
      return;
    }
    request.actor = payload;
    next();
  };
}

export function requireRoles(...roles: Role[]) {
  return (request: AuthenticatedRequest, response: Response, next: NextFunction): void => {
    if (!request.actor || !roles.includes(request.actor.role)) {
      response.status(403).json({
        error: "forbidden",
        message: `Requires one of: ${roles.join(", ")}`
      });
      return;
    }
    next();
  };
}

export function internalOnly(token: string) {
  return (request: Request, response: Response, next: NextFunction): void => {
    if (request.header("x-internal-token") !== token) {
      response.status(403).json({ error: "forbidden", message: "Internal endpoint" });
      return;
    }
    next();
  };
}

export function actorFromRequest(request: AuthenticatedRequest): TokenPayload {
  if (!request.actor) {
    throw new Error("Authenticated request has no actor");
  }
  return request.actor;
}
