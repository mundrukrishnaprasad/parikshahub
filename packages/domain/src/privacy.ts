/**
 * Access control rules for personal data. Invariant 10 says no one sees another
 * candidate's personal details, photo or answer sheet. These checks are used by
 * the API layer and by the invariant checker in tests.
 */

import type { Actor } from "./types.js";

export type { Actor } from "./types.js";

export type ResourceType =
  | "application"
  | "photo"
  | "answer_sheet"
  | "admit_card"
  | "result"
  | "fee_ledger"
  | "objection"
  | "department_selection"
  | "centre"
  | "answer_key"
  | "ops";

export interface Resource {
  type: ResourceType;
  applicationId?: string;
  departmentId?: string;
  centreId?: string;
}

export function canAccess(actor: Actor, resource: Resource): boolean {
  if (actor.role === "admin") {
    return true;
  }
  switch (resource.type) {
    case "application":
    case "photo":
    case "answer_sheet":
    case "admit_card":
    case "result":
    case "objection":
      return Boolean(
        resource.applicationId && actor.id === resource.applicationId
      );
    case "fee_ledger":
      return actor.role === "finance" || actor.role === "controller";
    case "department_selection":
      return (
        actor.role === "department" &&
        Boolean(resource.departmentId) &&
        actor.departmentId === resource.departmentId
      );
    case "centre":
      return actor.role === "controller" || actor.role === "scanner";
    case "answer_key":
      return actor.role === "expert" || actor.role === "controller";
    case "ops":
      return actor.role === "controller";
    default:
      return false;
  }
}

/**
 * A department sees candidate ids and ranks for its own posts, never the
 * candidate's photo, date of birth or answer sheet.
 */
export interface DepartmentSelectionRow {
  applicationId: string;
  rank: number;
  normalisedMarks: number;
  postId: string;
  departmentId: string;
}

export function redactSelectionForDepartment(
  actor: Actor,
  rows: readonly DepartmentSelectionRow[]
): DepartmentSelectionRow[] {
  if (actor.role === "admin") {
    return [...rows];
  }
  if (actor.role !== "department" || !actor.departmentId) {
    return [];
  }
  return rows.filter((row) => row.departmentId === actor.departmentId);
}

export function canSeeCandidateResult(
  actor: Actor,
  candidateId: string,
  published: boolean
): boolean {
  if (!published) {
    return false;
  }
  return actor.role === "admin" || actor.id === candidateId;
}

export function assertAccess(actor: Actor, resource: Resource): void {
  if (!canAccess(actor, resource)) {
    throw new Error(
      `Actor ${actor.id} (${actor.role}) is not allowed to access ${resource.type}`
    );
  }
}
