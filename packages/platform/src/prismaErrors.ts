/**
 * Prisma reports unique-constraint violations as P2002. Several idempotent
 * paths race deliberately (two services bootstrapping the clock, at-least-once
 * inbox marks, duplicate event deliveries); they need to recognise that race
 * as "someone else won" rather than crash.
 */
export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "P2002"
  );
}
