import { describe, it, expect } from "vitest";
import {
  statementDateFor,
  currentCycleOpen,
  nextCycleClose,
  dueDateFor,
} from "./cards";

const iso = (d: Date) => d.toISOString().slice(0, 10);

describe("cycle date math", () => {
  it("clamps a statement day past the end of the month", () => {
    expect(iso(statementDateFor(2026, 1, 31))).toBe("2026-02-28"); // Feb
    expect(iso(statementDateFor(2026, 3, 31))).toBe("2026-04-30"); // Apr
    expect(iso(statementDateFor(2026, 0, 15))).toBe("2026-01-15");
  });

  it("currentCycleOpen is this month's statement date once it has passed, else last month's", () => {
    expect(iso(currentCycleOpen(2, new Date("2026-09-05")))).toBe("2026-09-02");
    expect(iso(currentCycleOpen(2, new Date("2026-09-01")))).toBe("2026-08-02");
    expect(iso(currentCycleOpen(2, new Date("2026-09-02")))).toBe("2026-09-02"); // day-of counts
  });

  it("nextCycleClose is one month after the open date", () => {
    expect(iso(nextCycleClose(2, new Date("2026-09-05")))).toBe("2026-10-02");
    expect(iso(nextCycleClose(2, new Date("2026-09-01")))).toBe("2026-09-02");
  });

  it("dueDateFor wraps to next month when the due day is earlier than the statement day", () => {
    // cuts 25th, due 5th -> due next month's 5th
    expect(iso(dueDateFor(new Date("2026-09-25"), 25, 5))).toBe("2026-10-05");
    // cuts 2nd, due 20th -> same month
    expect(iso(dueDateFor(new Date("2026-09-02"), 2, 20))).toBe("2026-09-20");
  });
});
