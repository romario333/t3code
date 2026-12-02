import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import { describe, expect, it } from "vite-plus/test";

import { stampLimits } from "./LimitDayStart.ts";

const limits = (usedPercent: number): ServerProviderUsageLimits => ({
  checkedAt: "2026-12-28T08:00:00.000Z",
  windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent }],
});

const startOf = (result: ReturnType<typeof stampLimits>) =>
  result.limits.windows[0]?.usedPercentAtDayStart;

describe("stampLimits", () => {
  it("keeps the day's first reading until the day changes", () => {
    let readings = stampLimits({}, ["claude"], limits(40), "2026-12-28").readings;
    const later = stampLimits(readings, ["claude"], limits(55), "2026-12-28");
    expect(startOf(later)).toBe(40);
    expect(later.readings).toBe(readings);
    readings = later.readings;
    expect(startOf(stampLimits(readings, ["claude"], limits(56), "2026-12-29"))).toBe(56);
  });

  it("starts over from a lower reading after a reset", () => {
    const readings = stampLimits({}, ["claude"], limits(80), "2026-12-28").readings;
    const reset = stampLimits(readings, ["claude"], limits(0), "2026-12-28");
    expect(startOf(reset)).toBe(0);
    expect(startOf(stampLimits(reset.readings, ["claude"], limits(5), "2026-12-28"))).toBe(0);
  });

  it("keeps each scope's limits apart", () => {
    const readings = stampLimits({}, ["claude"], limits(40), "2026-12-28").readings;
    expect(startOf(stampLimits(readings, ["codex"], limits(70), "2026-12-28"))).toBe(70);
  });
});
