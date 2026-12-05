import { PrismaClient } from "@prisma/client";

export * from "@prisma/client";

/**
 * Every service creates its own client. The URL comes from the service
 * environment; in Docker it points at the shared local PostgreSQL instance.
 */
export function createPrismaClient(datasourceUrl?: string): PrismaClient {
  return new PrismaClient({
    ...(datasourceUrl ? { datasourceUrl } : {}),
    log: process.env.PRISMA_LOG === "1" ? ["warn", "error"] : ["error"]
  });
}
