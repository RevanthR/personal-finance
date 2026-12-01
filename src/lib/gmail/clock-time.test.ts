import { describe, it, expect } from "vitest";
import { reconcileClockTime } from "./clock-time";

// emailReceivedAt values are UTC; India is UTC+5:30.
describe("reconcileClockTime", () => {
  it("turns an ICICI 09:11 into 21:11 when the email came at 9:11 pm", () => {
    expect(reconcileClockTime("09:11", "2026-11-30", new Date("2026-11-30T15:41:40Z"))).toBe("21:11");
  });
  it("keeps a morning time when the email came in the morning", () => {
    expect(reconcileClockTime("09:11", "2026-11-30", new Date("2026-11-30T03:45:00Z"))).toBe("09:11");
  });
  it("12:30 with an evening email is 12:30 pm", () => {
    expect(reconcileClockTime("12:30", "2026-11-30", new Date("2026-11-30T07:05:00Z"))).toBe("12:30");
  });
  it("12:30 with a just-after-midnight email is 00:30", () => {
    expect(reconcileClockTime("12:30", "2026-11-30", new Date("2026-11-29T19:02:00Z"))).toBe("00:30");
  });
  it("leaves 24-hour times alone", () => {
    expect(reconcileClockTime("14:32", "2026-11-30", new Date("2026-11-30T09:05:00Z"))).toBe("14:32");
  });
  it("leaves it alone when the email arrived on another day", () => {
    expect(reconcileClockTime("11:50", "2026-11-29", new Date("2026-11-29T18:40:00Z"))).toBe("11:50");
  });
  it("leaves it alone without an email time", () => {
    expect(reconcileClockTime("09:11", "2026-11-30", null)).toBe("09:11");
  });
});
