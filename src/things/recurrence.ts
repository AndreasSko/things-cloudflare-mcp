/** Things stores date-only recurrence values as UTC-midnight Unix seconds.
 * These helpers describe stored rules; they do not generate Things entities.
 * Occurrence creation remains a Things client lifecycle operation.
 */
export const RECURRENCE_NEVER_ENDS = 64_092_211_200;
const DAY_SECONDS = 86_400;
const FREQUENCIES = { daily: 16, weekly: 256, monthly: 8, yearly: 4 } as const;

export interface RecurrenceInput {
  mode: "fixed" | "after_completion";
  frequency: keyof typeof FREQUENCIES;
  interval: number;
  startDate: string;
  weekdays?: number[];
  monthDay?: number | "last";
  month?: number;
  monthOrdinal?: number | "last";
  endDate?: string;
}

export interface RecurrenceDetail {
  dy?: number;
  mo?: number;
  wd?: number;
  wdo?: number;
}

export interface ThingsRecurrenceRule {
  rrv: 4;
  tp: 0 | 1;
  fu: 16 | 256 | 8 | 4;
  fa: number;
  of: RecurrenceDetail[];
  ia: number;
  sr: number;
  ed: number;
  rc: 0;
  ts: 0;
}

export class RecurrenceContractError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "RecurrenceContractError";
  }
}

type Validation = { valid: true; rule: ThingsRecurrenceRule } | { valid: false; reason: string };

/** Reject unknown offsets/counts and calendar selectors whose missing-day
 * policy has not been verified against Things. Never silently reinterpret one.
 */
export function validateRecurrenceRule(value: unknown): Validation {
  if (!object(value)) return invalid("invalid_recurrence_rule");
  if (Object.keys(value).some(key => !["rrv", "tp", "fu", "fa", "of", "ia", "sr", "ed", "rc", "ts"].includes(key))) {
    return invalid("unknown_recurrence_fields");
  }
  if (value.rrv !== 4 || (value.tp !== 0 && value.tp !== 1) ||
    !Object.values(FREQUENCIES).includes(value.fu as 16) || !integer(value.fa, 1, 1000) ||
    value.rc !== 0 || value.ts !== 0) return invalid("unsupported_recurrence_rule");
  if (![value.ia, value.sr, value.ed].every(dateSeconds) || Number(value.ed) < Number(value.ia) || (value.tp === 0 && Number(value.sr) > Number(value.ia))) {
    return invalid("invalid_recurrence_dates");
  }
  if (!Array.isArray(value.of) || value.of.length === 0 || value.of.length > 7) return invalid("invalid_recurrence_details");
  const seen = new Set<string>();
  for (const detail of value.of) {
    if (!object(detail) || !validDetail(Number(value.fu), detail)) return invalid("unsupported_recurrence_details");
    const key = JSON.stringify([detail.dy ?? null, detail.mo ?? null, detail.wd ?? null, detail.wdo ?? null]);
    if (seen.has(key)) return invalid("duplicate_recurrence_details");
    seen.add(key);
  }
  if ((value.fu === 16 || value.tp === 1) && value.of.length !== 1) return invalid("unsupported_recurrence_details");
  return { valid: true, rule: value as unknown as ThingsRecurrenceRule };
}

/** Build a version-4 rule from explicit civil dates and supported selectors.
 * Monthly/yearly numeric days are limited to 1–28. Use "last" for month end;
 * silently clipping a requested 29th/30th/31st could change its meaning.
 */
export function buildRecurrenceRule(value: unknown): ThingsRecurrenceRule {
  if (!object(value) || Object.keys(value).some(key => !["mode", "frequency", "interval", "startDate", "weekdays", "monthDay", "month", "monthOrdinal", "endDate"].includes(key))) {
    throw new RecurrenceContractError("invalid_recurrence_input");
  }
  const input = value as unknown as RecurrenceInput;
  if ((input.mode !== "fixed" && input.mode !== "after_completion") ||
    !Object.hasOwn(FREQUENCIES, input.frequency) || !integer(input.interval, 1, 1000)) {
    throw new RecurrenceContractError("invalid_recurrence_input");
  }
  const start = civilDateSeconds(input.startDate);
  const end = input.endDate === undefined ? RECURRENCE_NEVER_ENDS : civilDateSeconds(input.endDate);
  if (end < start) throw new RecurrenceContractError("invalid_recurrence_dates");
  const date = new Date(start * 1000);
  const day = date.getUTCDate();
  let details: RecurrenceDetail[];
  if (input.mode === "after_completion") {
    if ([input.weekdays, input.monthDay, input.month, input.monthOrdinal].some(value => value !== undefined)) {
      throw new RecurrenceContractError("after_completion_has_no_fixed_selectors");
    }
    if ((input.frequency === "monthly" || input.frequency === "yearly") && day > 28) {
      throw new RecurrenceContractError("unverified_missing_day_policy");
    }
    details = input.frequency === "weekly" ? [{ wd: date.getUTCDay() }]
      : input.frequency === "yearly" ? [{ dy: day - 1, mo: date.getUTCMonth() }]
      : [{ dy: input.frequency === "daily" ? 0 : day - 1 }];
  } else if (input.frequency === "daily") {
    if ([input.weekdays, input.monthDay, input.month, input.monthOrdinal].some(value => value !== undefined)) {
      throw new RecurrenceContractError("invalid_recurrence_selectors");
    }
    details = [{ dy: 0 }];
  } else if (input.frequency === "weekly") {
    if ([input.monthDay, input.month, input.monthOrdinal].some(value => value !== undefined)) {
      throw new RecurrenceContractError("invalid_recurrence_selectors");
    }
    const weekdays = input.weekdays ?? [date.getUTCDay()];
    if (!Array.isArray(weekdays) || weekdays.length === 0 || weekdays.length > 7 ||
      weekdays.some(value => !integer(value, 0, 6)) || new Set(weekdays).size !== weekdays.length) {
      throw new RecurrenceContractError("invalid_recurrence_selectors");
    }
    details = [...weekdays].sort((a, b) => a - b).map(wd => ({ wd }));
  } else {
    if (input.frequency === "monthly" && input.month !== undefined) throw new RecurrenceContractError("invalid_recurrence_selectors");
    const month = input.frequency === "yearly" ? input.month ?? date.getUTCMonth() + 1 : undefined;
    if (month !== undefined && !integer(month, 1, 12)) throw new RecurrenceContractError("invalid_recurrence_selectors");
    const monthField = month === undefined ? {} : { mo: month - 1 };
    if (input.monthOrdinal !== undefined) {
      if (input.monthDay !== undefined || !Array.isArray(input.weekdays) || input.weekdays.length !== 1 ||
        !integer(input.weekdays[0], 0, 6) || (input.monthOrdinal !== "last" && !integer(input.monthOrdinal, 1, 4))) {
        throw new RecurrenceContractError("invalid_recurrence_selectors");
      }
      details = [{ ...monthField, wd: input.weekdays[0], wdo: input.monthOrdinal === "last" ? -1 : input.monthOrdinal }];
    } else {
      if (input.weekdays !== undefined) throw new RecurrenceContractError("invalid_recurrence_selectors");
      const monthDay = input.monthDay ?? day;
      if (monthDay !== "last" && !integer(monthDay, 1, 28)) throw new RecurrenceContractError("unverified_missing_day_policy");
      details = [{ ...monthField, dy: monthDay === "last" ? -1 : monthDay - 1 }];
    }
  }
  const rule: ThingsRecurrenceRule = {
    rrv: 4, tp: input.mode === "fixed" ? 0 : 1,
    fu: FREQUENCIES[input.frequency], fa: input.interval,
    of: details, ia: start, sr: start, ed: end, rc: 0, ts: 0,
  };
  // ia is the first selected date on/after the chosen civil start boundary.
  // The native rule's sr is the reference used to choose that first date;
  // interval phase begins with ia's week/month/year, which can follow sr's.
  if (rule.tp === 0) {
    const first = nextFixedOccurrence({ ...rule, fa: 1 }, start);
    if (first === null) throw new RecurrenceContractError("recurrence_has_no_occurrence");
    rule.ia = first;
  }
  return rule;
}

export function buildRepeatingCreateFields(input: unknown, generationStartDate: string): Record<string, unknown> {
  const rr = buildRecurrenceRule(input);
  const boundary = civilDateSeconds(generationStartDate);
  if (rr.tp === 1) {
    if (rr.ia >= RECURRENCE_NEVER_ENDS) throw new RecurrenceContractError("recurrence_has_no_occurrence");
    // Commit the first occurrence in the same POST. Native after-completion
    // templates have no next date while that instance awaits completion.
    return { rr, st: 2, sr: null, tir: null, icsd: rr.ia + DAY_SECONDS, icc: 1, acrd: null, icp: false };
  }
  return { rr, st: 2, sr: null, tir: rr.ia, icsd: boundary, icc: 0, acrd: null, icp: false };
}

export function buildRepeatingFirstOccurrenceFields(input: unknown, templateId: string): Record<string, unknown> {
  const rr = buildRecurrenceRule(input);
  if (rr.tp !== 1 || typeof templateId !== "string" || templateId.length === 0 || rr.ia >= RECURRENCE_NEVER_ENDS) {
    throw new RecurrenceContractError("invalid_first_repeating_occurrence");
  }
  return { rr: null, rt: [templateId], rp: null, st: 2, sr: rr.ia, tir: rr.ia, icsd: null, icc: 0, acrd: null, icp: false, lt: true };
}

export interface RecurrenceUpdateContext {
  template: Record<string, unknown>;
  activeOccurrenceCount: number;
}

export function buildRepeatingRuleUpdate(input: unknown, generationStartDate: string, context?: RecurrenceUpdateContext): Record<string, unknown> {
  const rr = buildRecurrenceRule(input);
  const boundary = civilDateSeconds(generationStartDate);
  if (rr.tp === 1) {
    if (!context) throw new RecurrenceContractError("after_completion_update_requires_instance_reconciliation");
    const prior = validateRecurrenceRule(context.template.rr);
    if (!prior.valid || prior.rule.tp !== 1 || !integer(context.activeOccurrenceCount, 0, 1)) {
      throw new RecurrenceContractError("after_completion_update_requires_instance_reconciliation");
    }
    // Limit this path to interval/end changes. Moving the anchor or changing
    // units/mode/selectors requires reconciling already generated instances.
    for (const key of ["tp", "fu", "sr", "of"] as const) {
      if (JSON.stringify(rr[key]) !== JSON.stringify(prior.rule[key])) {
        throw new RecurrenceContractError("after_completion_update_requires_instance_reconciliation");
      }
    }
    // Native mode conversion may preserve an ia earlier than sr. An interval
    // update retains that historic anchor instead of replacing it with sr.
    rr.ia = prior.rule.ia;
    if (rr.ed < rr.ia) throw new RecurrenceContractError("invalid_recurrence_dates");
    const template = context.template;
    if (!dateSeconds(template.icsd) || !integer(template.icc, 0, Number.MAX_SAFE_INTEGER) ||
      typeof template.icp !== "boolean" || (template.tir !== null && !dateSeconds(template.tir))) {
      throw new RecurrenceContractError("invalid_recurrence_lifecycle");
    }
    if (template.acrd === null && context.activeOccurrenceCount === 1) {
      // The existing instance owns the next completion boundary. Native
      // rr-only mutations preserve tir/icsd/icc, including a nonnull tir.
      return { rr };
    }
    if (dateSeconds(template.acrd) && context.activeOccurrenceCount === 0) {
      const completion = new Date(template.acrd * 1000).toISOString().slice(0, 10);
      const next = buildAfterCompletionFields({ ...template, rr }, completion);
      return { rr, tir: next.tir };
    }
    throw new RecurrenceContractError("after_completion_update_requires_instance_reconciliation");
  }
  if (!context) throw new RecurrenceContractError("fixed_update_requires_instance_reconciliation");
  const prior = validateRecurrenceRule(context.template.rr);
  if (!prior.valid || prior.rule.tp !== 0) throw new RecurrenceContractError("fixed_update_requires_instance_reconciliation");
  const template = context.template;
  if (!dateSeconds(template.icsd) || !integer(template.icc, 0, Number.MAX_SAFE_INTEGER) ||
    !integer(context.activeOccurrenceCount, 0, Number.MAX_SAFE_INTEGER)) {
    throw new RecurrenceContractError("invalid_recurrence_lifecycle");
  }
  // icsd is the first civil day the client has not already generated. Moving
  // it back to Today could recreate an existing (or completed) occurrence.
  // Empty, never-generated templates can still be rescheduled earlier.
  const cutoff = template.icc > 0 || context.activeOccurrenceCount > 0
    ? Math.max(boundary, template.icsd) : boundary;
  return { rr, icsd: cutoff, tir: nextFixedOccurrence(rr, cutoff) };
}

export function buildRepeatingPauseFields(paused: unknown): { icp: boolean } {
  if (typeof paused !== "boolean") throw new RecurrenceContractError("invalid_recurrence_pause");
  return { icp: paused };
}

/** The engine must commit this WITH the generated occurrence's completion,
 * and verify both exact IDs. This helper creates no next task and changes no
 * instance-generation count/boundary: the native Things client owns those.
 */
export function buildAfterCompletionFields(template: Record<string, unknown>, completionDate: string): { acrd: number; tir: number | null } {
  const validation = validateRecurrenceRule(template.rr);
  if (!validation.valid || validation.rule.tp !== 1) throw new RecurrenceContractError("unsupported_after_completion_rule");
  if (template.icp === true) throw new RecurrenceContractError("repeating_template_paused");
  const rr = validation.rule;
  const completion = civilDateSeconds(completionDate);
  const date = new Date(completion * 1000);
  let next: number;
  if (rr.fu === 16 || rr.fu === 256) next = completion + rr.fa * DAY_SECONDS * (rr.fu === 256 ? 7 : 1);
  else {
    if (date.getUTCDate() > 28) throw new RecurrenceContractError("unverified_missing_day_policy");
    next = rr.fu === 8
      ? monthDate(date.getUTCFullYear(), date.getUTCMonth() + rr.fa, date.getUTCDate())
      : monthDate(date.getUTCFullYear() + rr.fa, date.getUTCMonth(), date.getUTCDate());
  }
  return { acrd: completion, tir: next <= rr.ed ? next : null };
}

/** Date-only calculation, never a list of real writable task IDs.
 * The interval phase comes from ia, not a drift-prone previous occurrence.
 */
export function nextFixedOccurrence(rule: ThingsRecurrenceRule, onOrAfter: number): number | null {
  const validation = validateRecurrenceRule(rule);
  if (!validation.valid || rule.tp !== 0 || !dateSeconds(onOrAfter)) throw new RecurrenceContractError("unsupported_fixed_recurrence");
  const start = Math.max(onOrAfter, rule.ia);
  if (start > rule.ed) return null;
  const anchor = new Date(rule.ia * 1000);
  if (rule.fu === 16) {
    const next = rule.ia + Math.ceil((start - rule.ia) / (rule.fa * DAY_SECONDS)) * rule.fa * DAY_SECONDS;
    return next <= rule.ed ? next : null;
  }
  const current = new Date(start * 1000);
  const anchorWeek = rule.ia - anchor.getUTCDay() * DAY_SECONDS;
  const currentWeek = start - current.getUTCDay() * DAY_SECONDS;
  const difference = rule.fu === 256 ? (currentWeek - anchorWeek) / (7 * DAY_SECONDS)
    : rule.fu === 8 ? (current.getUTCFullYear() - anchor.getUTCFullYear()) * 12 + current.getUTCMonth() - anchor.getUTCMonth()
    : current.getUTCFullYear() - anchor.getUTCFullYear();
  const firstCycle = Math.ceil(difference / rule.fa);
  // Every supported selector exists in every eligible period (days 1–28,
  // last day, weekdays, ordinals 1–4/last). At most the current and next
  // eligible periods are needed, even for a thousand-year interval.
  for (let cycle = firstCycle; cycle <= firstCycle + 1; cycle++) {
    const candidates = rule.of.map(detail => {
      if (rule.fu === 256) return anchorWeek + (cycle * rule.fa * 7 + detail.wd!) * DAY_SECONDS;
      if (rule.fu === 8) {
        const month = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() + cycle * rule.fa, 1));
        return selectedMonthDate(month.getUTCFullYear(), month.getUTCMonth(), detail);
      }
      return selectedMonthDate(anchor.getUTCFullYear() + cycle * rule.fa, detail.mo!, detail);
    }).filter(candidate => candidate >= start && candidate >= rule.ia && candidate <= rule.ed).sort((a, b) => a - b);
    if (candidates.length > 0) return candidates[0]!;
  }
  return null;
}

export function civilDateSeconds(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new RecurrenceContractError("invalid_recurrence_date");
  const [year, month, day] = value.split("-").map(Number) as [number, number, number];
  if (year < 1900 || year > 4001) throw new RecurrenceContractError("invalid_recurrence_date");
  const seconds = monthDate(year, month - 1, day);
  const date = new Date(seconds * 1000);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) throw new RecurrenceContractError("invalid_recurrence_date");
  return seconds;
}

function selectedMonthDate(year: number, month: number, detail: RecurrenceDetail): number {
  const last = new Date(Date.UTC(year, month + 1, 0));
  if (detail.dy !== undefined) return monthDate(year, month, detail.dy === -1 ? last.getUTCDate() : detail.dy + 1);
  if (detail.wdo === -1) return monthDate(year, month, last.getUTCDate() - (last.getUTCDay() - detail.wd! + 7) % 7);
  const first = new Date(Date.UTC(year, month, 1));
  return monthDate(year, month, 1 + (detail.wd! - first.getUTCDay() + 7) % 7 + (detail.wdo! - 1) * 7);
}

function validDetail(frequency: number, detail: Record<string, unknown>): boolean {
  if (Object.keys(detail).some(key => !["dy", "mo", "wd", "wdo"].includes(key))) return false;
  if (frequency === 16) return Object.keys(detail).length === 1 && detail.dy === 0;
  if (frequency === 256) return Object.keys(detail).length === 1 && integer(detail.wd, 0, 6);
  if (frequency === 4 ? !integer(detail.mo, 0, 11) : detail.mo !== undefined) return false;
  if (detail.dy !== undefined) return detail.wd === undefined && detail.wdo === undefined && (detail.dy === -1 || integer(detail.dy, 0, 27));
  return integer(detail.wd, 0, 6) && (detail.wdo === -1 || integer(detail.wdo, 1, 4));
}

function monthDate(year: number, month: number, day: number): number { return Date.UTC(year, month, day) / 1000; }
function dateSeconds(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value % DAY_SECONDS === 0 && value >= Date.UTC(1900, 0, 1) / 1000 && value <= RECURRENCE_NEVER_ENDS;
}
function integer(value: unknown, min: number, max: number): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max; }
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function invalid(reason: string): Validation { return { valid: false, reason }; }
