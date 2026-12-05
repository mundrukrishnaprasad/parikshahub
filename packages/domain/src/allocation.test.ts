import { describe, expect, it } from "vitest";
import {
  allocateSeats,
  cancelCentre,
  type AllocationCandidate,
  type AllocationCentre
} from "../src/allocation.js";
import { checkAllocationInvariants } from "../src/invariants.js";
import { seededRng } from "../src/random.js";

function centres(): AllocationCentre[] {
  return [
    { centreId: "c1", districtId: "d1", seats: 120, accessibleSeats: 12, scribeSeats: 4 },
    { centreId: "c2", districtId: "d1", seats: 100, accessibleSeats: 10, scribeSeats: 4 },
    { centreId: "c3", districtId: "d2", seats: 150, accessibleSeats: 15, scribeSeats: 6 },
    { centreId: "c4", districtId: "d3", seats: 80, accessibleSeats: 8, scribeSeats: 3 }
  ];
}

function candidates(count: number): AllocationCandidate[] {
  const rng = seededRng(7);
  return Array.from({ length: count }, (_, index) => {
    const accessibility =
      index % 50 === 0 ? "scribe" : index % 20 === 0 ? "ground_floor" : "none";
    return {
      applicationId: `app_${String(index).padStart(4, "0")}`,
      submittedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      districtPreferences: ["d1", "d2", "d3"],
      accessibility
    };
  });
}

describe("scenario 2: deterministic allocation without overfill", () => {
  it("places everyone, meets accessibility, and produces an identical rerun", () => {
    const people = candidates(400);
    const first = allocateSeats(people, centres(), {
      shiftId: "shift-1",
      runId: "run-1"
    });
    const second = allocateSeats(people, centres(), {
      shiftId: "shift-1",
      runId: "run-2"
    });

    expect(first.unallocated).toHaveLength(0);
    expect(first.inputHash).toBe(second.inputHash);
    const firstMapping = new Map(
      first.assignments.map((assignment) => [
        assignment.applicationId,
        `${assignment.centreId}:${assignment.seatNumber}`
      ])
    );
    for (const assignment of second.assignments) {
      expect(firstMapping.get(assignment.applicationId)).toBe(
        `${assignment.centreId}:${assignment.seatNumber}`
      );
    }
    expect(checkAllocationInvariants({ result: first, candidates: people, centres: centres() }).ok).toBe(true);
  });

  it("reports candidates when preferred districts have no capacity", () => {
    const people = candidates(500);
    const small = [
      { centreId: "c1", districtId: "d1", seats: 10, accessibleSeats: 2, scribeSeats: 1 }
    ];
    const result = allocateSeats(people, small, {
      shiftId: "shift-1",
      runId: "run-small"
    });
    expect(result.unallocated.length).toBe(490);
    expect(checkAllocationInvariants({ result, candidates: people, centres: small }).ok).toBe(true);
  });

  it("reserves accessible seats for accessibility candidates", () => {
    const people: AllocationCandidate[] = [
      {
        applicationId: "general",
        submittedAt: "2026-01-01T00:00:00.000Z",
        districtPreferences: ["d1"],
        accessibility: "none"
      },
      {
        applicationId: "scribe",
        submittedAt: "2026-01-02T00:00:00.000Z",
        districtPreferences: ["d1"],
        accessibility: "scribe"
      }
    ];
    const tiny = [
      { centreId: "c1", districtId: "d1", seats: 2, accessibleSeats: 1, scribeSeats: 1 }
    ];
    const result = allocateSeats(people, tiny, {
      shiftId: "shift-1",
      runId: "run-reserve"
    });
    expect(result.assignments).toHaveLength(2);
    const scribe = result.assignments.find((a) => a.applicationId === "scribe");
    expect(scribe?.accessibility).toBe("scribe");
  });
});

describe("scenario 3: centre cancellation moves only affected candidates", () => {
  it("keeps everyone else in place and reports the cards to reissue", () => {
    const people = candidates(300);
    const initial = allocateSeats(people, centres(), {
      shiftId: "shift-1",
      runId: "run-1"
    });
    const atC1 = initial.assignments.filter((a) => a.centreId === "c1");
    expect(atC1.length).toBeGreaterThan(0);

    const cancellation = cancelCentre(
      initial,
      people,
      centres(),
      "c1",
      { shiftId: "shift-1", runId: "run-2" }
    );

    const before = new Map(
      initial.assignments
        .filter((a) => a.centreId !== "c1")
        .map((a) => [a.applicationId, `${a.centreId}:${a.seatNumber}`])
    );
    for (const assignment of cancellation.result.assignments) {
      if (before.has(assignment.applicationId)) {
        expect(`${assignment.centreId}:${assignment.seatNumber}`).toBe(
          before.get(assignment.applicationId)
        );
      }
    }
    expect(cancellation.invalidatedCardApplicationIds.sort()).toEqual(
      atC1.map((a) => a.applicationId).sort()
    );
    expect(cancellation.result.assignments.some((a) => a.centreId === "c1")).toBe(false);
    const report = checkAllocationInvariants({
      result: cancellation.result,
      candidates: people.filter(
        (person) =>
          !cancellation.unallocated.some((item) => item.applicationId === person.applicationId)
      ),
      centres: centres().map((centre) =>
        centre.centreId === "c1" ? { ...centre, cancelled: true } : centre
      )
    });
    expect(report.ok, report.violations.join("; ")).toBe(true);
  });
});

describe("invariants 2 and 3 under random allocation inputs", () => {
  it("never overfills and always reruns identically", () => {
    const rng = seededRng(2026);
    for (let round = 0; round < 40; round += 1) {
      const centreCount = rng.int(2, 8);
      const randomCentres: AllocationCentre[] = Array.from(
        { length: centreCount },
        (_, index) => {
          const seats = rng.int(5, 60);
          const accessibleSeats = rng.int(0, Math.max(1, Math.floor(seats / 4)));
          return {
            centreId: `c${index}`,
            districtId: `d${rng.int(1, 4)}`,
            seats,
            accessibleSeats,
            scribeSeats: rng.int(0, accessibleSeats)
          };
        }
      );
      const randomPeople: AllocationCandidate[] = Array.from(
        { length: rng.int(10, 120) },
        (_, index) => ({
          applicationId: `a${index}`,
          submittedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, rng.int(0, 1000))).toISOString(),
          districtPreferences: [
            `d${rng.int(1, 4)}`,
            `d${rng.int(1, 4)}`,
            `d${rng.int(1, 4)}`
          ],
          accessibility: rng.pick(["none", "none", "none", "ground_floor", "scribe"] as const)
        })
      );
      const result = allocateSeats(randomPeople, randomCentres, {
        shiftId: "s1",
        runId: `r${round}`
      });
      const report = checkAllocationInvariants({
        result,
        candidates: randomPeople,
        centres: randomCentres
      });
      expect(report.ok, report.violations.join("; ")).toBe(true);

      const rerun = allocateSeats(randomPeople, randomCentres, {
        shiftId: "s1",
        runId: `rerun${round}`
      });
      const mapping = new Map(
        result.assignments.map((a) => [a.applicationId, `${a.centreId}:${a.seatNumber}`])
      );
      for (const assignment of rerun.assignments) {
        expect(mapping.get(assignment.applicationId)).toBe(
          `${assignment.centreId}:${assignment.seatNumber}`
        );
      }
    }
  });
});
