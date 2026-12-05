import { describe, expect, it } from "vitest";
import {
  canAccess,
  canSeeCandidateResult,
  redactSelectionForDepartment,
  type Actor
} from "../src/privacy.js";

const candidate: Actor = { id: "app_1", role: "candidate" };
const otherCandidate: Actor = { id: "app_2", role: "candidate" };
const finance: Actor = { id: "finance_1", role: "finance" };
const controller: Actor = { id: "controller_1", role: "controller" };
const department: Actor = { id: "dept_user", role: "department", departmentId: "dept_1" };
const admin: Actor = { id: "admin_1", role: "admin" };

describe("invariant 10: personal data is not visible to other candidates", () => {
  it("allows a candidate to see only their own records", () => {
    expect(canAccess(candidate, { type: "application", applicationId: "app_1" })).toBe(true);
    expect(canAccess(candidate, { type: "application", applicationId: "app_2" })).toBe(false);
    expect(canAccess(candidate, { type: "photo", applicationId: "app_2" })).toBe(false);
    expect(canAccess(candidate, { type: "answer_sheet", applicationId: "app_2" })).toBe(false);
    expect(canAccess(candidate, { type: "result", applicationId: "app_2" })).toBe(false);
    expect(canAccess(otherCandidate, { type: "admit_card", applicationId: "app_1" })).toBe(false);
  });

  it("does not let finance or departments read candidate documents", () => {
    expect(canAccess(finance, { type: "answer_sheet", applicationId: "app_1" })).toBe(false);
    expect(canAccess(finance, { type: "fee_ledger" })).toBe(true);
    expect(canAccess(controller, { type: "answer_sheet", applicationId: "app_1" })).toBe(false);
    expect(canAccess(department, { type: "application", applicationId: "app_1" })).toBe(false);
  });

  it("limits a department to its own selection", () => {
    expect(
      canAccess(department, { type: "department_selection", departmentId: "dept_1" })
    ).toBe(true);
    expect(
      canAccess(department, { type: "department_selection", departmentId: "dept_2" })
    ).toBe(false);
    expect(admin.role).toBe("admin");
    expect(
      canAccess(admin, { type: "department_selection", departmentId: "dept_2" })
    ).toBe(true);
  });

  it("redacts selections to the department's own posts", () => {
    const rows = [
      {
        applicationId: "app_1",
        rank: 1,
        normalisedMarks: 90,
        postId: "post_1",
        departmentId: "dept_1"
      },
      {
        applicationId: "app_2",
        rank: 2,
        normalisedMarks: 89,
        postId: "post_2",
        departmentId: "dept_2"
      }
    ];
    expect(redactSelectionForDepartment(department, rows)).toHaveLength(1);
    expect(redactSelectionForDepartment(department, rows)[0]?.departmentId).toBe("dept_1");
    expect(redactSelectionForDepartment(candidate, rows)).toHaveLength(0);
    expect(redactSelectionForDepartment(admin, rows)).toHaveLength(2);
  });

  it("never shows a result before publication", () => {
    expect(canSeeCandidateResult(candidate, "app_1", false)).toBe(false);
    expect(canSeeCandidateResult(candidate, "app_1", true)).toBe(true);
    expect(canSeeCandidateResult(candidate, "app_2", true)).toBe(false);
  });
});
