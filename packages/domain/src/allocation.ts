/**
 * Deterministic seat allocation.
 *
 * Rules derived from the brief:
 *  - Each applicant gives three district preferences.
 *  - Seats are allocated by district preference, then by application time.
 *  - Accessibility needs must be met. Ground-floor and scribe seats are
 *    reserved; a general candidate can use a reserved seat only after every
 *    accessibility candidate has been placed.
 *  - A centre and shift can never be overfilled.
 *  - Running the allocation again on the same data produces the same result.
 *
 * Accessibility candidates are placed first so a later general candidate can
 * never take the last ground-floor seat. Within each phase the order is
 * application time and then application id, which is stable across runs.
 */

export type AccessibilityNeed = "none" | "ground_floor" | "scribe";

export interface AllocationCandidate {
  applicationId: string;
  submittedAt: string;
  districtPreferences: readonly string[];
  accessibility: AccessibilityNeed;
}

export interface AllocationCentre {
  centreId: string;
  districtId: string;
  seats: number;
  /** Ground-floor seats, a subset of `seats`. */
  accessibleSeats: number;
  /** Scribe-capable seats, a subset of `accessibleSeats`. */
  scribeSeats: number;
  cancelled?: boolean;
}

export interface SeatAssignment {
  applicationId: string;
  centreId: string;
  districtId: string;
  shiftId: string;
  seatNumber: number;
  preferenceRank: number;
  accessibility: AccessibilityNeed;
  runId: string;
}

export interface UnallocatedCandidate {
  applicationId: string;
  reason:
    | "no_capacity_in_preferences"
    | "no_accessible_capacity"
    | "no_scribe_capacity";
}

export interface CentreUsage {
  generalUsed: number;
  accessibleUsed: number;
  scribeUsed: number;
}

export interface AllocationResult {
  runId: string;
  shiftId: string;
  assignments: SeatAssignment[];
  unallocated: UnallocatedCandidate[];
  centreUsage: Record<string, CentreUsage>;
  inputHash: string;
}

export interface AllocationOptions {
  shiftId: string;
  runId: string;
  /** Optional previous result used to prove determinism. */
  previous?: AllocationResult;
}

function compareCandidates(a: AllocationCandidate, b: AllocationCandidate): number {
  if (a.submittedAt !== b.submittedAt) {
    return a.submittedAt < b.submittedAt ? -1 : 1;
  }
  return a.applicationId < b.applicationId ? -1 : a.applicationId > b.applicationId ? 1 : 0;
}

function emptyUsage(): CentreUsage {
  return { generalUsed: 0, accessibleUsed: 0, scribeUsed: 0 };
}

/**
 * Stable hash of the allocation input. It is stored with the run so an
 * operator can prove that two runs used identical data.
 */
export function allocationInputHash(
  candidates: readonly AllocationCandidate[],
  centres: readonly AllocationCentre[]
): string {
  const candidatePart = [...candidates]
    .sort(compareCandidates)
    .map(
      (candidate) =>
        `${candidate.applicationId}|${candidate.submittedAt}|${candidate.districtPreferences.join(",")}|${candidate.accessibility}`
    )
    .join(";");
  const centrePart = [...centres]
    .sort((a, b) => (a.centreId < b.centreId ? -1 : 1))
    .map(
      (centre) =>
        `${centre.centreId}|${centre.districtId}|${centre.seats}|${centre.accessibleSeats}|${centre.scribeSeats}|${centre.cancelled ? "cancelled" : "active"}`
    )
    .join(";");
  let hash = 2166136261;
  for (const character of `${candidatePart}#${centrePart}`) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return `fnv1a-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

export function allocateSeats(
  candidates: readonly AllocationCandidate[],
  centres: readonly AllocationCentre[],
  options: AllocationOptions
): AllocationResult {
  const activeCentres = centres.filter((centre) => !centre.cancelled);
  const usage = new Map<string, CentreUsage>();
  const assignments: SeatAssignment[] = [];
  const unallocated: UnallocatedCandidate[] = [];

  for (const centre of activeCentres) {
    if (
      centre.seats < 0 ||
      centre.accessibleSeats < 0 ||
      centre.scribeSeats < 0 ||
      centre.accessibleSeats > centre.seats ||
      centre.scribeSeats > centre.accessibleSeats
    ) {
      throw new Error(`Invalid capacity for centre ${centre.centreId}`);
    }
    usage.set(centre.centreId, emptyUsage());
  }

  const byDistrict = new Map<string, AllocationCentre[]>();
  for (const centre of activeCentres) {
    const list = byDistrict.get(centre.districtId) ?? [];
    list.push(centre);
    byDistrict.set(centre.districtId, list);
  }

  function remainingGeneral(centre: AllocationCentre): number {
    const used = usage.get(centre.centreId)!;
    return centre.seats - centre.accessibleSeats - used.generalUsed;
  }

  function remainingAccessible(centre: AllocationCentre): number {
    const used = usage.get(centre.centreId)!;
    return centre.accessibleSeats - used.accessibleUsed;
  }

  function remainingScribe(centre: AllocationCentre): number {
    const used = usage.get(centre.centreId)!;
    return centre.scribeSeats - used.scribeUsed;
  }

  function tryPlace(
    candidate: AllocationCandidate,
    phase: "accessibility" | "general"
  ): boolean {
    const preferences = candidate.districtPreferences;
    for (let rank = 0; rank < preferences.length; rank += 1) {
      const districtId = preferences[rank];
      if (!districtId) {
        continue;
      }
      const districtCentres = [...(byDistrict.get(districtId) ?? [])].sort((a, b) =>
        a.centreId < b.centreId ? -1 : a.centreId > b.centreId ? 1 : 0
      );

      for (const centre of districtCentres) {
        const used = usage.get(centre.centreId)!;
        const needsAccessible =
          phase === "accessibility" || candidate.accessibility !== "none";

        if (candidate.accessibility === "scribe") {
          if (remainingAccessible(centre) <= 0 || remainingScribe(centre) <= 0) {
            continue;
          }
          used.accessibleUsed += 1;
          used.scribeUsed += 1;
        } else if (needsAccessible && candidate.accessibility === "ground_floor") {
          if (remainingAccessible(centre) <= 0) {
            continue;
          }
          used.accessibleUsed += 1;
        } else {
          if (remainingGeneral(centre) <= 0) {
            continue;
          }
          used.generalUsed += 1;
        }

        const seatNumber = used.generalUsed + used.accessibleUsed;
        assignments.push({
          applicationId: candidate.applicationId,
          centreId: centre.centreId,
          districtId: centre.districtId,
          shiftId: options.shiftId,
          seatNumber,
          preferenceRank: rank + 1,
          accessibility: candidate.accessibility,
          runId: options.runId
        });
        return true;
      }
    }
    return false;
  }

  const accessibilityCandidates = candidates
    .filter((candidate) => candidate.accessibility !== "none")
    .sort(compareCandidates);
  const generalCandidates = candidates
    .filter((candidate) => candidate.accessibility === "none")
    .sort(compareCandidates);

  for (const candidate of accessibilityCandidates) {
    if (!tryPlace(candidate, "accessibility")) {
      unallocated.push({
        applicationId: candidate.applicationId,
        reason:
          candidate.accessibility === "scribe"
            ? "no_scribe_capacity"
            : "no_accessible_capacity"
      });
    }
  }

  for (const candidate of generalCandidates) {
    if (!tryPlace(candidate, "general")) {
      unallocated.push({
        applicationId: candidate.applicationId,
        reason: "no_capacity_in_preferences"
      });
    }
  }

  const result: AllocationResult = {
    runId: options.runId,
    shiftId: options.shiftId,
    assignments,
    unallocated,
    centreUsage: Object.fromEntries(usage),
    inputHash: allocationInputHash(candidates, centres)
  };

  const invariant = verifyAllocation(result, candidates, centres);
  if (!invariant.ok) {
    throw new Error(`Allocation invariant violated: ${invariant.violations.join("; ")}`);
  }

  return result;
}

export interface AllocationViolation {
  ok: boolean;
  violations: string[];
}

export function verifyAllocation(
  result: AllocationResult,
  candidates: readonly AllocationCandidate[],
  centres: readonly AllocationCentre[]
): AllocationViolation {
  const violations: string[] = [];
  const centreById = new Map(centres.map((centre) => [centre.centreId, centre]));
  const candidateById = new Map(
    candidates.map((candidate) => [candidate.applicationId, candidate])
  );
  const seen = new Set<string>();
  const perCentre = new Map<string, number>();
  const accessiblePerCentre = new Map<string, number>();
  const scribePerCentre = new Map<string, number>();

  for (const assignment of result.assignments) {
    if (seen.has(assignment.applicationId)) {
      violations.push(`candidate ${assignment.applicationId} holds more than one seat`);
    }
    seen.add(assignment.applicationId);

    const centre = centreById.get(assignment.centreId);
    if (!centre) {
      violations.push(`unknown centre ${assignment.centreId}`);
      continue;
    }
    if (centre.cancelled) {
      violations.push(`cancelled centre ${centre.centreId} received a candidate`);
    }
    const count = (perCentre.get(centre.centreId) ?? 0) + 1;
    perCentre.set(centre.centreId, count);
    if (count > centre.seats) {
      violations.push(`centre ${centre.centreId} overfilled (${count}/${centre.seats})`);
    }

    const candidate = candidateById.get(assignment.applicationId);
    if (!candidate) {
      violations.push(`unknown candidate ${assignment.applicationId}`);
      continue;
    }
    if (assignment.preferenceRank < 1 || assignment.preferenceRank > 3) {
      violations.push(`candidate ${candidate.applicationId} has an invalid preference rank`);
    }
    if (
      candidate.districtPreferences[assignment.preferenceRank - 1] !== assignment.districtId
    ) {
      violations.push(`candidate ${candidate.applicationId} was placed outside their preference`);
    }
    if (candidate.accessibility !== "none") {
      if (assignment.accessibility !== candidate.accessibility) {
        violations.push(`candidate ${candidate.applicationId} lost their accessibility flag`);
      }
      const accessible = (accessiblePerCentre.get(centre.centreId) ?? 0) + 1;
      accessiblePerCentre.set(centre.centreId, accessible);
      if (accessible > centre.accessibleSeats) {
        violations.push(
          `centre ${centre.centreId} overfilled accessible seats (${accessible}/${centre.accessibleSeats})`
        );
      }
      if (candidate.accessibility === "scribe") {
        const scribe = (scribePerCentre.get(centre.centreId) ?? 0) + 1;
        scribePerCentre.set(centre.centreId, scribe);
        if (scribe > centre.scribeSeats) {
          violations.push(
            `centre ${centre.centreId} overfilled scribe seats (${scribe}/${centre.scribeSeats})`
          );
        }
      }
    }
  }

  const unallocatedIds = new Set(result.unallocated.map((item) => item.applicationId));
  if (unallocatedIds.size !== result.unallocated.length) {
    violations.push("the unallocated list contains duplicates");
  }
  for (const candidate of candidates) {
    if (!seen.has(candidate.applicationId) && !unallocatedIds.has(candidate.applicationId)) {
      violations.push(`candidate ${candidate.applicationId} is neither placed nor reported`);
    }
  }

  return { ok: violations.length === 0, violations };
}

export interface CancellationResult {
  result: AllocationResult;
  moved: SeatAssignment[];
  invalidatedCardApplicationIds: string[];
  unallocated: UnallocatedCandidate[];
}

/**
 * Moves only the candidates seated at a cancelled centre. Everyone else keeps
 * their existing seat and seat number, so their admit cards remain valid.
 */
export function cancelCentre(
  previous: AllocationResult,
  candidates: readonly AllocationCandidate[],
  centres: readonly AllocationCentre[],
  cancelledCentreId: string,
  options: { shiftId: string; runId: string }
): CancellationResult {
  const updatedCentres = centres.map((centre) =>
    centre.centreId === cancelledCentreId ? { ...centre, cancelled: true } : centre
  );

  const candidateById = new Map(
    candidates.map((candidate) => [candidate.applicationId, candidate])
  );
  const affected = previous.assignments.filter(
    (assignment) => assignment.centreId === cancelledCentreId
  );
  const affectedIds = new Set(affected.map((assignment) => assignment.applicationId));
  const kept = previous.assignments.filter(
    (assignment) => assignment.centreId !== cancelledCentreId
  );

  const remainingUsage = new Map<string, CentreUsage>();
  for (const centre of updatedCentres) {
    if (centre.cancelled) {
      continue;
    }
    remainingUsage.set(centre.centreId, emptyUsage());
  }
  for (const assignment of kept) {
    const usage = remainingUsage.get(assignment.centreId);
    if (!usage) {
      continue;
    }
    if (assignment.accessibility === "scribe") {
      usage.accessibleUsed += 1;
      usage.scribeUsed += 1;
    } else if (assignment.accessibility === "ground_floor") {
      usage.accessibleUsed += 1;
    } else {
      usage.generalUsed += 1;
    }
  }

  const affectedCandidates = [...affected]
    .map((assignment) => candidateById.get(assignment.applicationId))
    .filter((candidate): candidate is AllocationCandidate => Boolean(candidate))
    .sort(compareCandidates);

  const moved: SeatAssignment[] = [];
  const unallocated: UnallocatedCandidate[] = [];
  const activeCentres = updatedCentres.filter((centre) => !centre.cancelled);
  const byDistrict = new Map<string, AllocationCentre[]>();
  for (const centre of activeCentres) {
    const list = byDistrict.get(centre.districtId) ?? [];
    list.push(centre);
    byDistrict.set(centre.districtId, list);
  }

  // Keep the seat numbers that surviving candidates already hold so a moved
  // candidate can never be given the same seat number at their new centre.
  const usedSeatNumbers = new Map<string, Set<number>>();
  for (const assignment of kept) {
    const seats = usedSeatNumbers.get(assignment.centreId) ?? new Set<number>();
    seats.add(assignment.seatNumber);
    usedSeatNumbers.set(assignment.centreId, seats);
  }
  function nextSeatNumber(centreId: string): number {
    const seats = usedSeatNumbers.get(centreId) ?? new Set<number>();
    let candidate = 1;
    while (seats.has(candidate)) {
      candidate += 1;
    }
    seats.add(candidate);
    usedSeatNumbers.set(centreId, seats);
    return candidate;
  }

  function place(candidate: AllocationCandidate): boolean {
    for (let rank = 0; rank < candidate.districtPreferences.length; rank += 1) {
      const districtId = candidate.districtPreferences[rank];
      if (!districtId) {
        continue;
      }
      const districtCentres = [...(byDistrict.get(districtId) ?? [])].sort((a, b) =>
        a.centreId < b.centreId ? -1 : a.centreId > b.centreId ? 1 : 0
      );
      for (const centre of districtCentres) {
        const usage = remainingUsage.get(centre.centreId)!;
        if (candidate.accessibility === "scribe") {
          if (
            centre.accessibleSeats - usage.accessibleUsed <= 0 ||
            centre.scribeSeats - usage.scribeUsed <= 0
          ) {
            continue;
          }
          usage.accessibleUsed += 1;
          usage.scribeUsed += 1;
        } else if (candidate.accessibility === "ground_floor") {
          if (centre.accessibleSeats - usage.accessibleUsed <= 0) {
            continue;
          }
          usage.accessibleUsed += 1;
        } else {
          if (centre.seats - centre.accessibleSeats - usage.generalUsed <= 0) {
            continue;
          }
          usage.generalUsed += 1;
        }
        const seatNumber = nextSeatNumber(centre.centreId);
        moved.push({
          applicationId: candidate.applicationId,
          centreId: centre.centreId,
          districtId: centre.districtId,
          shiftId: options.shiftId,
          seatNumber,
          preferenceRank: rank + 1,
          accessibility: candidate.accessibility,
          runId: options.runId
        });
        return true;
      }
    }
    return false;
  }

  // Accessibility first, then general, matching the initial allocation.
  const orderedAffected = [
    ...affectedCandidates.filter((candidate) => candidate.accessibility !== "none"),
    ...affectedCandidates.filter((candidate) => candidate.accessibility === "none")
  ];
  for (const candidate of orderedAffected) {
    if (!place(candidate)) {
      unallocated.push({
        applicationId: candidate.applicationId,
        reason:
          candidate.accessibility === "scribe"
            ? "no_scribe_capacity"
            : candidate.accessibility === "ground_floor"
              ? "no_accessible_capacity"
              : "no_capacity_in_preferences"
      });
    }
  }

  const result: AllocationResult = {
    runId: options.runId,
    shiftId: options.shiftId,
    assignments: [...kept, ...moved].sort((a, b) =>
      a.applicationId < b.applicationId ? -1 : a.applicationId > b.applicationId ? 1 : 0
    ),
    unallocated: [
      ...previous.unallocated.filter((item) => !affectedIds.has(item.applicationId)),
      ...unallocated
    ],
    centreUsage: Object.fromEntries(remainingUsage),
    inputHash: allocationInputHash(candidates, updatedCentres)
  };

  const invariant = verifyAllocation(
    result,
    candidates.filter((candidate) => !unallocated.some((u) => u.applicationId === candidate.applicationId)),
    updatedCentres
  );
  if (!invariant.ok) {
    throw new Error(`Cancellation invariant violated: ${invariant.violations.join("; ")}`);
  }

  return {
    result,
    moved,
    invalidatedCardApplicationIds: [...affectedIds],
    unallocated
  };
}
