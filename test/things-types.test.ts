import { describe, expect, it } from "vitest";
import {
  EntityType,
  HistoryOperation,
  StartBucket,
  TaskSchedule,
  TaskStatus,
  TaskType,
  extractHistoryKeyIds,
  isTerminalPage,
  nextStartIndex,
  parseHistorySlot,
  unixSecondsToIso,
  unixSecondsToMs,
} from "../src/things/types";

describe("Things Cloud timestamp conversion", () => {
  it("treats Things timestamps as Unix seconds", () => {
    expect(unixSecondsToIso(0)).toBe("1970-01-01T00:00:00.000Z");
    expect(unixSecondsToIso(1_495_584_000)).toBe("2017-05-24T00:00:00.000Z");
    expect(unixSecondsToMs(1_495_584_000)).toBe(1_495_584_000_000);
  });
});

describe("wire enums", () => {
  it("matches reference schedule, status, and type values", () => {
    expect(TaskSchedule).toEqual({ Inbox: 0, Anytime: 1, Someday: 2 });
    expect(TaskStatus).toEqual({ Pending: 0, Cancelled: 2, Completed: 3 });
    expect(TaskType).toEqual({ Action: 0, Project: 1, Heading: 2 });
    expect(StartBucket).toEqual({ Normal: 0, Tonight: 1 });
  });

  it("keeps legacy numeric entity discriminators available", () => {
    expect(EntityType.Task).toBe(0);
    expect(EntityType.ChecklistItem).toBe(1);
    expect(EntityType.Project).toBe(2);
    expect(EntityType.Area).toBe(3);
    expect(EntityType.Tag).toBe(4);
  });

  it("has the expected history operation values", () => {
    expect(HistoryOperation).toEqual({ Create: 0, Modify: 1, Delete: 2 });
  });
});

describe("parseHistorySlot", () => {
  it("parses reference-shaped task payloads without rewriting fields", () => {
    const slot = {
      "AD55F048-9A28-4260-A07B-6BA5C0D39AC9": {
        t: HistoryOperation.Create,
        e: "Task3",
        p: {
          ar: [],
          tir: 1_377_993_600,
          tt: "A task",
          tr: false,
          tp: TaskType.Action,
          tg: ["CC-Things-Tag-High"],
          pr: [],
          ss: TaskStatus.Completed,
          sr: 1_377_993_600,
          st: TaskSchedule.Anytime,
          sb: StartBucket.Normal,
          agr: [],
        },
      },
    };

    const entries = parseHistorySlot(slot);

    expect(entries).toEqual([
      expect.objectContaining({
        uuid: "79nXdTuWMhUAsaqH9pRpu4",
        operation: HistoryOperation.Create,
        entityType: EntityType.Task,
        payload: slot["AD55F048-9A28-4260-A07B-6BA5C0D39AC9"].p,
        isKnownEntityType: true,
        isTombstone: false,
      }),
    ]);
  });

  it("parses area, tag, checklist, and legacy numeric project entries", () => {
    const slot = {
      "area-1": { t: HistoryOperation.Create, e: "Area2", p: { tt: "Home" } },
      "tag-1": {
        t: HistoryOperation.Create,
        e: "Tag3",
        p: { tt: "errands", pn: ["parent-tag"], sh: "e" },
      },
      "checklist-1": {
        t: HistoryOperation.Create,
        e: "ChecklistItem",
        p: { tt: "Step 1", ts: ["task-uuid-1"], ss: TaskStatus.Pending },
      },
      "project-1": {
        t: HistoryOperation.Create,
        e: EntityType.Project,
        p: { tt: "Home improvement", tp: TaskType.Project },
      },
    };

    const entries = parseHistorySlot(slot);
    expect(entries.map((entry) => entry.entityType)).toEqual([
      EntityType.Area,
      EntityType.Tag,
      EntityType.ChecklistItem,
      EntityType.Project,
    ]);
  });

  it("keeps Tombstone2 payloads available for the sync fold", () => {
    const entries = parseHistorySlot({
      "tombstone-id": {
        t: HistoryOperation.Create,
        e: "Tombstone2",
        p: { dloid: "task-deleted", dld: 1_495_911_948.86 },
      },
    });

    expect(entries[0]).toMatchObject({
      uuid: "tombstone-id",
      entityType: Number.NaN,
      isKnownEntityType: false,
      payload: { dloid: "task-deleted", dld: 1_495_911_948.86 },
    });
  });

  it("marks direct delete entries as tombstones", () => {
    const entries = parseHistorySlot({
      "task-uuid-2": { t: HistoryOperation.Delete, e: EntityType.Task, p: {} },
    });

    expect(entries[0]).toMatchObject({
      uuid: "task-uuid-2",
      isTombstone: true,
      operation: HistoryOperation.Delete,
    });
  });

  it("preserves unknown payload fields without stripping them", () => {
    const slot = {
      "task-1": {
        t: HistoryOperation.Create,
        e: "Task6",
        p: {
          tt: "Task title",
          futureField: "should be kept",
          nested: { data: [1, 2, 3] },
        },
      },
    };

    const entries = parseHistorySlot(slot);
    expect(entries[0]?.payload).toMatchObject({
      futureField: "should be kept",
      nested: { data: [1, 2, 3] },
    });
  });

  it("handles a slot with multiple UUIDs", () => {
    const entries = parseHistorySlot({
      "task-a": { t: HistoryOperation.Create, e: "Task6", p: { tt: "A" } },
      "task-b": { t: HistoryOperation.Modify, e: "Task6", p: { tt: "B" } },
    });

    expect(entries.map((entry) => entry.uuid).sort()).toEqual(["task-a", "task-b"]);
  });

  it("returns empty array for an empty slot", () => {
    expect(parseHistorySlot({})).toEqual([]);
  });
});

describe("history page utilities", () => {
  it("detects terminal pages", () => {
    expect(isTerminalPage({ "current-item-index": 5, items: [] })).toBe(true);
    expect(
      isTerminalPage({ "current-item-index": 0, items: [{ "t-1": { t: 0, e: 0, p: {} } }] }),
    ).toBe(false);
  });

  it("returns the next slot start index", () => {
    expect(
      nextStartIndex(2, {
        "current-item-index": 99,
        items: [{ "t-1": { t: 0, e: 0, p: {} } }],
      }),
    ).toBe(3);
  });
});

describe("extractHistoryKeyIds", () => {
  it("handles array and object response formats", () => {
    expect(extractHistoryKeyIds(["key-1", "key-2"])).toEqual(["key-1", "key-2"]);
    expect(extractHistoryKeyIds({ keys: ["key-a", "key-b"] })).toEqual([
      "key-a",
      "key-b",
    ]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(extractHistoryKeyIds({} as any)).toEqual([]);
  });
});
