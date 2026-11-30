import { describe, expect, it } from "vitest";
import {
  buildAfterCompletionFields, buildRecurrenceRule, buildRepeatingCreateFields,
  buildRepeatingPauseFields, buildRepeatingRuleUpdate, civilDateSeconds,
  nextFixedOccurrence, RECURRENCE_NEVER_ENDS, validateRecurrenceRule, buildRepeatingFirstOccurrenceFields,
  type RecurrenceInput, type ThingsRecurrenceRule,
} from "../src/things/recurrence";

const input: RecurrenceInput = { mode: "fixed", frequency: "daily", interval: 1, startDate: "2026-01-01" };
const day = civilDateSeconds;
const date = (seconds: number | null) => seconds === null ? null : new Date(seconds * 1000).toISOString().slice(0, 10);

function sequence(rule: ThingsRecurrenceRule, count: number): Array<string | null> {
  const result: Array<string | null> = [];
  let boundary = rule.ia;
  for (let index = 0; index < count; index++) {
    const next = nextFixedOccurrence(rule, boundary);
    result.push(date(next));
    if (next === null) break;
    boundary = next + 86_400;
  }
  return result;
}

describe("Things recurrence contracts", () => {
  it("builds date-only daily rules with the observed version and end sentinel", () => {
    const rule = buildRecurrenceRule({ ...input, interval: 3 });
    expect(rule).toEqual({ rrv: 4, tp: 0, fu: 16, fa: 3, of: [{ dy: 0 }], ia: day("2026-01-01"), sr: day("2026-01-01"), ed: RECURRENCE_NEVER_ENDS, rc: 0, ts: 0 });
    expect(sequence(rule, 4)).toEqual(["2026-01-01", "2026-01-04", "2026-01-07", "2026-01-10"]);
  });

  it("keeps multiple weekdays increasing from a midweek initial boundary", () => {
    const rule = buildRecurrenceRule({ ...input, frequency: "weekly", startDate: "2026-01-08", weekdays: [5, 1, 3, 2, 4] });
    expect(sequence(rule, 7)).toEqual(["2026-01-08", "2026-01-09", "2026-01-12", "2026-01-13", "2026-01-14", "2026-01-15", "2026-01-16"]);
  });

  it("wraps Saturday/Sunday without returning a date before the previous occurrence", () => {
    const rule = buildRecurrenceRule({ ...input, frequency: "weekly", startDate: "2026-01-10", weekdays: [6, 0] });
    expect(sequence(rule, 4)).toEqual(["2026-01-10", "2026-01-11", "2026-01-17", "2026-01-18"]);
  });

  it("starts interval phase in the first selected week rather than the earlier reference week", () => {
    const rule = buildRecurrenceRule({ ...input, frequency: "weekly", interval: 4, startDate: "2024-12-26", weekdays: [2] });
    expect(rule.sr).toBe(day("2024-12-26"));
    expect(rule.ia).toBe(day("2024-12-31"));
    expect(sequence(rule, 3)).toEqual(["2024-12-31", "2025-01-28", "2025-02-25"]);
  });

  it("keeps monthly phase after selecting a first occurrence in the following month", () => {
    const rule = buildRecurrenceRule({ ...input, frequency: "monthly", interval: 2, startDate: "2026-01-20", monthDay: 1 });
    expect(sequence(rule, 3)).toEqual(["2026-02-01", "2026-04-01", "2026-06-01"]);
  });

  it.each([
    ["2026-01-31", ["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30"]],
    ["2028-01-31", ["2028-01-31", "2028-02-29", "2028-03-31", "2028-04-30"]],
  ])("selects each real month's last day from %s without month-addition drift", (startDate, expected) => {
    expect(sequence(buildRecurrenceRule({ ...input, frequency: "monthly", startDate, monthDay: "last" }), 4)).toEqual(expected);
  });

  it("selects nth and last weekdays in their month without returning a past first candidate", () => {
    expect(sequence(buildRecurrenceRule({ ...input, frequency: "monthly", startDate: "2026-01-20", weekdays: [1], monthOrdinal: 1 }), 3)).toEqual(["2026-02-02", "2026-03-02", "2026-04-06"]);
    expect(sequence(buildRecurrenceRule({ ...input, frequency: "monthly", startDate: "2026-01-01", weekdays: [0], monthOrdinal: "last" }), 3)).toEqual(["2026-01-25", "2026-02-22", "2026-03-29"]);
  });

  it("keeps yearly intervals and explicit month selection in civil calendar years", () => {
    const rule = buildRecurrenceRule({ ...input, frequency: "yearly", interval: 2, startDate: "2026-06-01", month: 3, monthDay: 7 });
    expect(sequence(rule, 3)).toEqual(["2027-03-07", "2029-03-07", "2031-03-07"]);
  });

  it("honors finite inclusive end dates for every detail rather than only whole cycles", () => {
    const rule = buildRecurrenceRule({ ...input, frequency: "weekly", weekdays: [1, 3, 5], startDate: "2026-03-02", endDate: "2026-03-04" });
    expect(sequence(rule, 4)).toEqual(["2026-03-02", "2026-03-04", null]);
    expect(nextFixedOccurrence(rule, day("2026-03-05"))).toBeNull();
  });

  it("does not turn date-only rules into timezone-dependent midnight instants around DST", () => {
    const spring = buildRecurrenceRule({ ...input, startDate: "2026-03-28" });
    const autumn = buildRecurrenceRule({ ...input, startDate: "2026-10-24" });
    expect(sequence(spring, 4)).toEqual(["2026-03-28", "2026-03-29", "2026-03-30", "2026-03-31"]);
    expect(sequence(autumn, 4)).toEqual(["2026-10-24", "2026-10-25", "2026-10-26", "2026-10-27"]);
    expect(day("2026-03-30") - day("2026-03-29")).toBe(86_400);
  });

  it("builds template fields without generating a real occurrence or moving its ordinary When", () => {
    const fields = buildRepeatingCreateFields(input, "2025-12-31");
    expect(fields).toMatchObject({ st: 2, sr: null, tir: day("2026-01-01"), icsd: day("2025-12-31"), icc: 0, acrd: null, icp: false });
    expect(fields).not.toHaveProperty("rt");
    expect(fields).not.toHaveProperty("rp");
    expect(buildRepeatingRuleUpdate({ ...input, frequency: "monthly", monthDay: 1 }, "2026-01-20", { template: fields, activeOccurrenceCount: 0 })).toMatchObject({ icsd: day("2026-01-20"), tir: day("2026-02-01") });
  });

  it("preserves the consumed fixed boundary instead of regenerating today's occurrence", () => {
    const template = { rr: buildRecurrenceRule(input), icsd: day("2026-01-02"), icc: 1 };
    const patch = buildRepeatingRuleUpdate(input, "2026-01-01", { template, activeOccurrenceCount: 1 });
    expect(patch).toEqual({ rr: buildRecurrenceRule(input), icsd: day("2026-01-02"), tir: day("2026-01-02") });
    expect(patch).not.toHaveProperty("icc");
    expect(patch).not.toHaveProperty("rt");
  });

  it("protects an existing fixed occurrence even when the creation counter is zero", () => {
    const template = { rr: buildRecurrenceRule(input), icsd: day("2026-01-02"), icc: 0 };
    expect(buildRepeatingRuleUpdate(input, "2026-01-01", { template, activeOccurrenceCount: 1 })).toMatchObject({ icsd: day("2026-01-02"), tir: day("2026-01-02") });
  });

  it("retains the fixed generation boundary after all generated instances have completed", () => {
    const template = { rr: buildRecurrenceRule(input), icsd: day("2026-01-08"), icc: 4 };
    expect(buildRepeatingRuleUpdate(input, "2026-01-01", { template, activeOccurrenceCount: 0 })).toMatchObject({ icsd: day("2026-01-08"), tir: day("2026-01-08") });
    expect(buildRepeatingRuleUpdate(input, "2026-01-10", { template, activeOccurrenceCount: 0 })).toMatchObject({ icsd: day("2026-01-10"), tir: day("2026-01-10") });
  });

  it("allows an empty never-generated fixed template to start earlier", () => {
    const template = { rr: buildRecurrenceRule({ ...input, startDate: "2026-02-01" }), icsd: day("2026-02-01"), icc: 0 };
    expect(buildRepeatingRuleUpdate(input, "2026-01-01", { template, activeOccurrenceCount: 0 })).toMatchObject({ icsd: day("2026-01-01"), tir: day("2026-01-01") });
  });

  it("rejects missing or unknown fixed generation metadata before building a patch", () => {
    const template = { rr: buildRecurrenceRule(input), icsd: day("2026-01-02"), icc: 1 };
    expect(() => buildRepeatingRuleUpdate(input, "2026-01-01")).toThrow("fixed_update_requires_instance_reconciliation");
    expect(() => buildRepeatingRuleUpdate(input, "2026-01-01", { template: { ...template, rr: null }, activeOccurrenceCount: 0 })).toThrow("fixed_update_requires_instance_reconciliation");
    for (const change of [{ icsd: undefined }, { icsd: null }, { icsd: "2026-01-02" }, { icsd: day("2026-01-02") + 1 }, { icc: undefined }, { icc: -1 }, { icc: 1.5 }]) {
      expect(() => buildRepeatingRuleUpdate(input, "2026-01-01", { template: { ...template, ...change }, activeOccurrenceCount: 0 })).toThrow("invalid_recurrence_lifecycle");
    }
    for (const activeOccurrenceCount of [-1, 0.5, NaN]) {
      expect(() => buildRepeatingRuleUpdate(input, "2026-01-01", { template, activeOccurrenceCount })).toThrow("invalid_recurrence_lifecycle");
    }
  });

  it("pauses and resumes with only the observed pause field", () => {
    expect(buildRepeatingPauseFields(true)).toEqual({ icp: true });
    expect(buildRepeatingPauseFields(false)).toEqual({ icp: false });
    expect(() => buildRepeatingPauseFields("false")).toThrow("invalid_recurrence_pause");
  });

  it("creates an after-completion template with its first exact linked instance", () => {
    const recurrence = { ...input, mode: "after_completion" as const };
    expect(buildRepeatingCreateFields(recurrence, "2026-01-01")).toEqual({ rr: buildRecurrenceRule(recurrence), st: 2, sr: null, tir: null, icsd: day("2026-01-02"), icc: 1, acrd: null, icp: false });
    expect(buildRepeatingFirstOccurrenceFields(recurrence, "synthetic-template")).toEqual({ rr: null, rt: ["synthetic-template"], rp: null, st: 2, sr: day("2026-01-01"), tir: day("2026-01-01"), icsd: null, icc: 0, acrd: null, icp: false, lt: true });
    expect(() => buildRepeatingFirstOccurrenceFields(input, "synthetic-template")).toThrow("invalid_first_repeating_occurrence");
    expect(() => buildRepeatingFirstOccurrenceFields(recurrence, "")).toThrow("invalid_first_repeating_occurrence");
  });

  it("advances after-completion weekly rules from actual completion rather than a fixed weekday", () => {
    const rr = buildRecurrenceRule({ ...input, mode: "after_completion", frequency: "weekly", interval: 4, startDate: "2026-01-05" });
    expect(rr.of).toEqual([{ wd: 1 }]);
    expect(buildAfterCompletionFields({ rr, icp: false }, "2026-01-08")).toEqual({ acrd: day("2026-01-08"), tir: day("2026-02-05") });
    expect(() => nextFixedOccurrence(rr, rr.ia)).toThrow("unsupported_fixed_recurrence");
  });

  it("supports ordinary monthly/yearly completion intervals and stops at the end", () => {
    const monthly = buildRecurrenceRule({ ...input, mode: "after_completion", frequency: "monthly", startDate: "2026-01-21", endDate: "2026-03-01" });
    expect(buildAfterCompletionFields({ rr: monthly }, "2026-01-21")).toEqual({ acrd: day("2026-01-21"), tir: day("2026-02-21") });
    expect(buildAfterCompletionFields({ rr: monthly }, "2026-02-21")).toEqual({ acrd: day("2026-02-21"), tir: null });
    const yearly = buildRecurrenceRule({ ...input, mode: "after_completion", frequency: "yearly", startDate: "2026-01-21" });
    expect(buildAfterCompletionFields({ rr: yearly }, "2026-02-20")).toEqual({ acrd: day("2026-02-20"), tir: day("2027-02-20") });
  });

  it("does not invent client lifecycle state when updating after-completion rules", () => {
    expect(() => buildRepeatingRuleUpdate({ ...input, mode: "after_completion" }, "2026-01-01")).toThrow("after_completion_update_requires_instance_reconciliation");
    const rr = buildRecurrenceRule({ ...input, mode: "after_completion" });
    expect(() => buildAfterCompletionFields({ rr, icp: true }, "2026-01-02")).toThrow("repeating_template_paused");
    expect(() => buildRecurrenceRule({ ...input, mode: "after_completion", weekdays: [1] })).toThrow("after_completion_has_no_fixed_selectors");
  });

  it("updates only the after-completion rule while one existing occurrence owns the boundary", () => {
    const existing = { ...input, mode: "after_completion" as const, frequency: "weekly" as const };
    const template = { rr: buildRecurrenceRule(existing), acrd: null, tir: day("2026-01-01"), icsd: day("2026-01-01"), icc: 1, icp: false };
    const changed = { ...existing, interval: 2, endDate: "2026-12-31" };
    expect(buildRepeatingRuleUpdate(changed, "2026-02-01", { template, activeOccurrenceCount: 1 })).toEqual({ rr: buildRecurrenceRule(changed) });
    for (const activeOccurrenceCount of [0, 2]) expect(() => buildRepeatingRuleUpdate(changed, "2026-02-01", { template, activeOccurrenceCount })).toThrow("after_completion_update_requires_instance_reconciliation");
    for (const alteration of [{ frequency: "daily" }, { startDate: "2026-01-02" }]) expect(() => buildRepeatingRuleUpdate({ ...changed, ...alteration }, "2026-02-01", { template, activeOccurrenceCount: 1 })).toThrow("after_completion_update_requires_instance_reconciliation");
    expect(() => buildRepeatingRuleUpdate(changed, "2026-02-01", { template: { ...template, icc: -1 }, activeOccurrenceCount: 1 })).toThrow("invalid_recurrence_lifecycle");
  });

  it("recalculates an ungenerated after-completion boundary from the stored completion date", () => {
    const existing = { ...input, mode: "after_completion" as const, frequency: "weekly" as const };
    const template = { rr: buildRecurrenceRule(existing), acrd: day("2026-01-08"), tir: day("2026-01-15"), icsd: day("2026-01-08"), icc: 1, icp: false };
    const changed = { ...existing, interval: 2 };
    expect(buildRepeatingRuleUpdate(changed, "2026-02-01", { template, activeOccurrenceCount: 0 })).toEqual({ rr: buildRecurrenceRule(changed), tir: day("2026-01-22") });
    expect(() => buildRepeatingRuleUpdate(changed, "2026-02-01", { template, activeOccurrenceCount: 1 })).toThrow("after_completion_update_requires_instance_reconciliation");
    expect(() => buildRepeatingRuleUpdate(changed, "2026-02-01", { template: { ...template, icp: true }, activeOccurrenceCount: 0 })).toThrow("repeating_template_paused");
  });

  it("jumps directly across large calendar intervals", () => {
    const rr = buildRecurrenceRule({ ...input, frequency: "yearly", startDate: "1900-01-01", interval: 1000 });
    expect(nextFixedOccurrence(rr, day("2900-01-02"))).toBe(day("3900-01-01"));
    expect(nextFixedOccurrence(rr, day("3900-01-02"))).toBeNull();
  });

  it("preserves the historical initial anchor of a native after-completion conversion", () => {
    const existing = { ...input, mode: "after_completion" as const, startDate: "2026-01-03" };
    const rr = { ...buildRecurrenceRule(existing), ia: day("2026-01-02") };
    expect(validateRecurrenceRule(rr).valid).toBe(true);
    const template = { rr, acrd: null, tir: day("2026-01-03"), icsd: day("2026-01-03"), icc: 2, icp: false };
    const updated = buildRepeatingRuleUpdate({ ...existing, interval: 2 }, "2026-01-04", { template, activeOccurrenceCount: 1 });
    expect(updated).toEqual({ rr: { ...rr, fa: 2 } });
  });

  it.each([29, 30, 31])("rejects a numeric monthly %s until Things missing-day behavior is verified", monthDay => {
    expect(() => buildRecurrenceRule({ ...input, frequency: "monthly", monthDay })).toThrow("unverified_missing_day_policy");
  });

  it("rejects leap-day, fifth-weekday and short-month completion assumptions", () => {
    expect(() => buildRecurrenceRule({ ...input, frequency: "yearly", month: 2, monthDay: 29 })).toThrow("unverified_missing_day_policy");
    expect(() => buildRecurrenceRule({ ...input, frequency: "monthly", weekdays: [1], monthOrdinal: 5 })).toThrow("invalid_recurrence_selectors");
    const rr = buildRecurrenceRule({ ...input, mode: "after_completion", frequency: "monthly" });
    expect(() => buildAfterCompletionFields({ rr }, "2026-01-31")).toThrow("unverified_missing_day_policy");
  });

  it("rejects unknown versions, offsets, finite counts and malformed raw selectors", () => {
    const rr = buildRecurrenceRule(input);
    for (const changed of [{ rrv: 3 }, { ts: 1 }, { rc: 4 }, { fa: 0 }, { fu: 17 }, { unknown: true }, { ia: rr.ia + 1 }, { sr: rr.ia + 86_400 }, { of: [{ dy: 30 }] }, { of: [{ dy: 0 }, { dy: 0 }] }]) {
      expect(validateRecurrenceRule({ ...rr, ...changed }).valid).toBe(false);
    }
  });

  it("validates real calendar dates, input ranges and selector exclusivity", () => {
    for (const startDate of ["2026-02-29", "2026-13-01", "2026-00-01", "2026-01-32", "01/01/2026", "2026-01-01T00:00:00Z"]) expect(() => buildRecurrenceRule({ ...input, startDate })).toThrow();
    for (const interval of [0, -1, 1.5, NaN, Infinity, 1001]) expect(() => buildRecurrenceRule({ ...input, interval })).toThrow();
    for (const changed of [{ frequency: "hourly" }, { mode: "unknown" }, { extra: true }, { frequency: "weekly", weekdays: [] }, { frequency: "weekly", weekdays: [1, 1] }, { frequency: "weekly", weekdays: [7] }, { frequency: "monthly", weekdays: [1] }, { frequency: "daily", monthDay: 1 }]) expect(() => buildRecurrenceRule({ ...input, ...changed })).toThrow();
  });
});
