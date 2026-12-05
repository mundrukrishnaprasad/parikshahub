/**
 * Shared domain primitives. These types are deliberately storage-agnostic so the
 * same rules run in unit tests, the HTTP services and the scenario runner.
 */

export type IsoDateString = string;

export type Role =
  | "candidate"
  | "finance"
  | "controller"
  | "scanner"
  | "expert"
  | "department"
  | "admin";

export interface Actor {
  id: string;
  role: Role;
  departmentId?: string;
  centreId?: string;
}

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = {
  now: () => new Date()
};

export function fixedClock(iso: IsoDateString): Clock {
  const instant = new Date(iso);
  if (Number.isNaN(instant.getTime())) {
    throw new Error(`Invalid fixed clock instant: ${iso}`);
  }
  return { now: () => new Date(instant) };
}

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function mean(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  return values.reduce((total, value) => total + value, 0) / values.length;
}

/**
 * Population standard deviation. The brief does not specify sample vs
 * population; population is used so the result is defined for a complete shift
 * and is documented in docs/solution.md.
 */
export function standardDeviation(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const average = mean(values);
  const variance =
    values.reduce((total, value) => total + (value - average) ** 2, 0) /
    values.length;
  return Math.sqrt(variance);
}

export function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

export function assertNever(value: never): never {
  throw new Error(`Unexpected value: ${String(value)}`);
}
