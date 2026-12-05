import type { PrismaClient } from "@parikshahub/db";
import { isUniqueViolation } from "./prismaErrors.js";

/**
 * Time is a system input, not `Date.now()` scattered through the code. Every
 * service reads the same persisted clock, so a scenario can move the
 * publication minute without waiting.
 */
export class SystemClock {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly initial = new Date("2026-12-05T09:00:00.000Z")
  ) {}

  async now(): Promise<string> {
    try {
      const row = await this.prisma.systemClock.upsert({
        where: { id: "singleton" },
        update: {},
        create: { id: "singleton", currentTime: this.initial }
      });
      return row.currentTime.toISOString();
    } catch (error) {
      // Several services usually boot at once. The loser of the bootstrap race
      // reads the row the winner created.
      if (!isUniqueViolation(error)) {
        throw error;
      }
      const row = await this.prisma.systemClock.findUnique({
        where: { id: "singleton" }
      });
      if (!row) {
        throw error;
      }
      return row.currentTime.toISOString();
    }
  }

  async nowDate(): Promise<Date> {
    return new Date(await this.now());
  }

  async set(iso: string): Promise<string> {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) {
      throw new Error(`Invalid clock value ${iso}`);
    }
    try {
      const row = await this.prisma.systemClock.upsert({
        where: { id: "singleton" },
        update: { currentTime: date },
        create: { id: "singleton", currentTime: date }
      });
      return row.currentTime.toISOString();
    } catch (error) {
      if (!isUniqueViolation(error)) {
        throw error;
      }
      const row = await this.prisma.systemClock.update({
        where: { id: "singleton" },
        data: { currentTime: date }
      });
      return row.currentTime.toISOString();
    }
  }

  async advance(milliseconds: number): Promise<string> {
    const current = new Date(await this.now());
    return this.set(new Date(current.getTime() + milliseconds).toISOString());
  }

  async reset(): Promise<string> {
    return this.set(this.initial.toISOString());
  }
}
