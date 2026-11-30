import { describe, expect, it } from "vitest";
import {
  todayMidnightUtc,
  validateWriteSafety,
  validateWriteToolArguments,
} from "../src/tools/write";

describe("write command guards", () => {
  it("rejects dates that would roll over to a different day", () => {
    expect(validateWriteToolArguments("schedule_task", {
      taskId: "test", when: "2026-02-31",
    })).toMatchObject({ valid: false });
    expect(validateWriteToolArguments("create_task", {
      title: "[MCP TEST] Test", deadline: "2026-02-31",
    })).toMatchObject({ valid: false });
  });

  it("requires an account time zone for relative dates", () => {
    expect(validateWriteSafety("move_to_today", {
      taskId: "test", commandId: "today-command",
    }, {
      enabled: true, dryRun: false,
    })).toMatchObject({ valid: false, code: "write_time_zone_missing" });
  });

  it("uses the account calendar day near UTC midnight", () => {
    const instant = new Date("2026-09-24T22:30:00Z");
    expect(todayMidnightUtc("Europe/Berlin", instant)).toBe(
      Date.UTC(2026, 8, 25) / 1000,
    );
    expect(todayMidnightUtc("America/Los_Angeles", instant)).toBe(
      Date.UTC(2026, 8, 24) / 1000,
    );
  });
});
