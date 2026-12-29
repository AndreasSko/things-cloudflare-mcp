import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { normalizeThingsId } from "../src/things/identifiers";
import {
  EntityType,
  HistoryOperation,
  StartBucket,
  TaskSchedule,
  TaskStatus,
  TaskType,
  unixSecondsToIso,
  type HistoryPageResponse,
  type HistorySlot,
} from "../src/things/types";
import {
  installFakeThingsCloud,
} from "./helpers/fake-things-cloud";
import { runReadTool } from "../src/tools/read";
import { syncNow } from "../src/sync/engine";
import { crc32Utf8 } from "../src/things/notes";

const authHeaders = { authorization: "Bearer test-token" };

describe("milestone 6 sync engine", () => {
  it("requires bearer auth for the internal sync route", async () => {
    const response = await SELF.fetch("https://worker.local/internal/sync");

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "unauthorized" });
  });

  it("exposes a protected manual sync route", async () => {
    installFakeThingsCloud({
      historyKeys: ["route-history"],
      histories: {
        "route-history": historyFromSlots([taskSlot("route-task", "Route task")]),
      },
    });

    const response = await SELF.fetch("https://worker.local/internal/sync", {
      headers: authHeaders,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      status: "success",
      historyKeyId: "route-history",
      pagesProcessed: 1,
      itemsProcessed: 1,
    });
  });

  it("folds Things history entities into SQLite rows", async () => {
    installFakeThingsCloud({
      historyKeys: ["fold-history"],
      histories: {
        "fold-history": historyFromSlots([
          areaSlot("area-home", "Home"),
          tagSlot("tag-errands", "Errands", {
            parentTagId: "tag-parent",
            shortcut: "e",
          }),
          projectSlot("project-renovation", "Renovation"),
          {
            "task-today": {
              t: HistoryOperation.Create,
              e: EntityType.Task,
              p: {
                tt: "Call electrician",
                st: TaskSchedule.Anytime,
                ss: TaskStatus.Pending,
                tir: Date.UTC(2026, 0, 1) / 1000,
                ti: 0,
                tg: ["tag-errands"],
                ar: ["area-home"],
              },
            },
          },
          {
            "task-upcoming": {
              t: HistoryOperation.Create,
              e: EntityType.Task,
              p: {
                tt: "Buy paint",
                st: TaskSchedule.Someday,
                ss: TaskStatus.Pending,
                sr: Date.UTC(2026, 0, 2) / 1000,
                pr: ["project-renovation"],
                sb: StartBucket.Normal,
              },
            },
            "checklist-sand": {
              t: HistoryOperation.Create,
              e: EntityType.ChecklistItem,
              p: {
                tt: "Sand wall",
                ts: ["task-upcoming"],
                ss: TaskStatus.Pending,
                ix: 1,
              },
            },
          },
          {
            "heading-supplies": {
              t: HistoryOperation.Create,
              e: EntityType.Task,
              p: {
                tt: "Supplies",
                st: TaskSchedule.Anytime,
                ss: TaskStatus.Pending,
                tp: TaskType.Heading,
                pr: ["project-renovation"],
              },
            },
            "task-heading-child": {
              t: HistoryOperation.Create,
              e: EntityType.Task,
              p: {
                tt: "Choose primer",
                st: TaskSchedule.Anytime,
                ss: TaskStatus.Pending,
                agr: ["heading-supplies"],
              },
            },
          },
          taskSlot("task-deleted", "Temporary task"),
          {
            "task-deleted": {
              t: HistoryOperation.Delete,
              e: EntityType.Task,
              p: {},
            },
          },
          {
            "trash-tombstone": {
              t: HistoryOperation.Create,
              e: "Tombstone2",
              p: { dloid: "task-heading-child", dld: Date.UTC(2026, 0, 3) / 1000 },
            },
          },
          {
            "mystery-item": {
              t: HistoryOperation.Create,
              e: 99,
              p: { tt: "Unknown" },
            },
          },
        ]),
      },
    });

    const stub = accountStub("folds Things history entities into SQLite rows");
    const response = await stub.fetch("https://account.local/sync");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      status: "success",
      itemsProcessed: 12,
      diagnostics: { unknownItems: 1 },
    });

    const state = await inspect(stub);
    expect(state.cursor).toBe("10");
    expect(state.tasks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "task-today",
          title: "Call electrician",
          st: TaskSchedule.Anytime,
          ss: TaskStatus.Pending,
          tir: Date.UTC(2026, 0, 1) / 1000,
          tir_iso: unixSecondsToIso(Date.UTC(2026, 0, 1) / 1000),
          area_id: "area-home",
          deleted_at: null,
        }),
        expect.objectContaining({
          id: "task-upcoming",
          title: "Buy paint",
          st: TaskSchedule.Someday,
          ss: TaskStatus.Pending,
          sr: Date.UTC(2026, 0, 2) / 1000,
          sr_iso: unixSecondsToIso(Date.UTC(2026, 0, 2) / 1000),
          project_id: "project-renovation",
          deleted_at: null,
        }),
        expect.objectContaining({
          id: "project-renovation",
          title: "Renovation",
          tp: TaskType.Project,
        }),
        expect.objectContaining({
          id: "heading-supplies",
          tp: TaskType.Heading,
          project_id: "project-renovation",
        }),
        expect.objectContaining({
          id: "task-heading-child",
          heading_id: "heading-supplies",
          deleted_by_history_index: 8,
        }),
        expect.objectContaining({
          id: "task-deleted",
          deleted_by_history_index: 7,
        }),
      ]),
    );
    expect(state.defaultReadableTaskIds).not.toContain("task-deleted");
    expect(state.areas).toEqual([
      expect.objectContaining({ id: "area-home", title: "Home" }),
    ]);
    expect(state.tags).toEqual([
      expect.objectContaining({
        id: "tag-errands",
        parent_tag_id: "tag-parent",
        shortcut: "e",
        title: "Errands",
      }),
    ]);
    expect(state.checklistItems).toEqual([
      expect.objectContaining({
        id: "checklist-sand",
        task_id: "task-upcoming",
        title: "Sand wall",
      }),
    ]);
    expect(state.taskTags).toEqual([{ task_id: "task-today", tag_id: "tag-errands" }]);
    expect(state.events).toEqual([
      expect.objectContaining({ code: "unknown_item_kind" }),
    ]);
  });

  it("preserves unchanged fields when folding partial history modifications", async () => {
    const scheduled = Date.UTC(2026, 0, 1) / 1000;
    installFakeThingsCloud({
      historyKeys: ["partial-history"],
      histories: {
        "partial-history": historyFromSlots([
          areaSlot("partial-area", "Work"),
          { "partial-area": { t: HistoryOperation.Modify, e: EntityType.Area, p: { ix: 2 } } },
          tagSlot("partial-tag", "Review", { parentTagId: "parent-tag" }),
          { "partial-tag": { t: HistoryOperation.Modify, e: EntityType.Tag, p: { sh: "r" } } },
          projectSlot("partial-project", "Release"),
          {
            "completed-task": {
              t: HistoryOperation.Create,
              e: EntityType.Task,
              p: {
                tt: "Already finished",
                st: TaskSchedule.Anytime,
                ss: TaskStatus.Pending,
                tp: TaskType.Action,
                sr: scheduled,
                tir: scheduled,
                pr: ["partial-project"],
                tg: ["partial-tag"],
              },
            },
          },
          { "completed-task": { t: HistoryOperation.Modify, e: EntityType.Task, p: { ss: TaskStatus.Completed } } },
          { "completed-task": { t: HistoryOperation.Modify, e: EntityType.Task, p: { st: TaskSchedule.Anytime, sr: scheduled, tir: scheduled } } },
          {
            "active-task": {
              t: HistoryOperation.Create,
              e: EntityType.Task,
              p: { tt: "Still active", st: TaskSchedule.Anytime, ss: TaskStatus.Pending, sr: scheduled, tir: scheduled },
            },
          },
          { "active-task": { t: HistoryOperation.Modify, e: EntityType.Task, p: { nt: "Updated note" } } },
          {
            "partial-checklist": {
              t: HistoryOperation.Create,
              e: EntityType.ChecklistItem,
              p: { tt: "Check the result", ts: ["active-task"], ss: TaskStatus.Pending },
            },
          },
          { "partial-checklist": { t: HistoryOperation.Modify, e: EntityType.ChecklistItem, p: { ss: TaskStatus.Completed } } },
        ]),
      },
    });

    const stub = accountStub("preserves partial modifications");
    const response = await stub.fetch("https://account.local/sync");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ status: "success" });

    const state = await inspect(stub);
    expect(state.areas).toEqual([expect.objectContaining({ id: "partial-area", title: "Work" })]);
    expect(state.tags).toEqual([expect.objectContaining({
      id: "partial-tag", title: "Review", shortcut: "r", parent_tag_id: "parent-tag",
    })]);
    expect(state.checklistItems).toEqual([expect.objectContaining({
      id: "partial-checklist", task_id: "active-task", title: "Check the result",
    })]);
    expect(state.tasks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "completed-task", title: "Already finished", st: TaskSchedule.Anytime,
        ss: TaskStatus.Completed, project_id: "partial-project",
      }),
      expect.objectContaining({
        id: "active-task", title: "Still active", st: TaskSchedule.Anytime,
        ss: TaskStatus.Pending,
      }),
    ]));
    expect(state.taskTags).toEqual([{ task_id: "completed-task", tag_id: "partial-tag" }]);

    const today = await runInDurableObject(stub, (_instance, durableState) =>
      runReadTool(durableState.storage.sql, "get_today", {}, "Europe/Berlin", { status: "cached" }),
    );
    expect((today.tasks as Array<{ id: string }>).map((task) => task.id)).toEqual(["active-task"]);
  });

  it("applies explicit null and empty-array clears in partial modifications", async () => {
    installFakeThingsCloud({
      historyKeys: ["explicit-clears"],
      histories: {
        "explicit-clears": historyFromSlots([
          {
            "clear-task": {
              t: HistoryOperation.Create,
              e: EntityType.Task,
              p: {
                tt: "Clear fields", st: TaskSchedule.Anytime, ss: TaskStatus.Pending,
                sr: 100, tir: 100, pr: ["old-project"], tg: ["old-tag"],
              },
            },
          },
          {
            "clear-task": {
              t: HistoryOperation.Modify,
              e: EntityType.Task,
              p: { sr: null, tir: null, pr: [], tg: [] },
            },
          },
        ]),
      },
    });

    const stub = accountStub("applies explicit clears");
    const response = await stub.fetch("https://account.local/sync");
    expect(response.status).toBe(200);
    const state = await inspect(stub);
    expect(state.tasks).toEqual([expect.objectContaining({
      id: "clear-task", title: "Clear fields", st: TaskSchedule.Anytime,
      sr: null, tir: null, project_id: null,
    })]);
    expect(state.taskTags).toEqual([]);
  });

  it("does not advance the cursor when a page fetch fails", async () => {
    installFakeThingsCloud({
      failures: [{ pathIncludes: "/items", status: 500, times: 3 }],
      historyKeys: ["failure-history"],
      histories: {
        "failure-history": historyFromSlots([taskSlot("task-after-failure", "Later")]),
      },
    });

    const stub = accountStub("does not advance the cursor when a page fetch fails");
    const failed = await stub.fetch("https://account.local/sync");

    expect(failed.status).toBe(503);
    await expect(failed.json()).resolves.toMatchObject({
      ok: false,
      status: "failed",
      endIndex: 0,
      pagesProcessed: 0,
      itemsProcessed: 0,
    });

    const failedState = await inspect(stub);
    expect(failedState.cursor).toBe("0");
    expect(failedState.tasks).toEqual([]);

    installFakeThingsCloud({
      historyKeys: ["failure-history"],
      histories: {
        "failure-history": historyFromSlots([taskSlot("task-after-failure", "Later")]),
      },
    });
    const recovered = await stub.fetch("https://account.local/sync");

    expect(recovered.status).toBe(200);
    await expect(recovered.json()).resolves.toMatchObject({
      ok: true,
      endIndex: 1,
      pagesProcessed: 1,
    });
  });

  it("is idempotent when repeated with no new history", async () => {
    installFakeThingsCloud({
      historyKeys: ["idempotent-history"],
      histories: {
        "idempotent-history": historyFromSlots([
          taskSlot("task-idempotent", "Stable task"),
        ]),
      },
    });

    const stub = accountStub("is idempotent when repeated with no new history");
    const first = await stub.fetch("https://account.local/sync");
    const second = await stub.fetch("https://account.local/sync");

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    await expect(second.json()).resolves.toMatchObject({
      ok: true,
      pagesProcessed: 0,
      itemsProcessed: 0,
      endIndex: 1,
    });

    const state = await inspect(stub);
    expect(state.tasks).toHaveLength(1);
    expect(state.rawHistoryItems).toHaveLength(1);
    expect(state.runs.map((run) => run.status)).toEqual(["success", "success"]);
  });

  it("resumes a page-budget-limited sync without duplicates", async () => {
    const slots = Array.from({ length: 51 }, (_, index) =>
      taskSlot(`budget-task-${index}`, `Budget task ${index}`),
    );
    installFakeThingsCloud({
      historyKeys: ["budget-history"],
      histories: {
        "budget-history": pagedHistory(slots),
      },
    });

    const stub = accountStub("resumes a page-budget-limited sync without duplicates");
    const first = await stub.fetch("https://account.local/sync");

    expect(first.status).toBe(200);
    await expect(first.json()).resolves.toMatchObject({
      ok: true,
      status: "partial",
      partialReason: "page_budget",
      endIndex: 50,
      pagesProcessed: 50,
      itemsProcessed: 50,
      diagnostics: {
        budgets: {
          pageBudgetReached: true,
        },
      },
    });

    const second = await stub.fetch("https://account.local/sync");

    expect(second.status).toBe(200);
    await expect(second.json()).resolves.toMatchObject({
      ok: true,
      status: "success",
      endIndex: 51,
      pagesProcessed: 1,
      itemsProcessed: 1,
    });

    const state = await inspect(stub);
    expect(state.tasks).toHaveLength(51);
    expect(new Set(state.tasks.map((task) => task.id)).size).toBe(51);
    expect(state.runs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: "partial",
          pages_processed: 50,
          items_processed: 50,
        }),
      ]),
    );
  });

  it("advances history by returned slots, not current-item-index", async () => {
    const fakeCloud = installFakeThingsCloud({
      historyKeys: ["high-water-history"],
      histories: {
        "high-water-history": {
          meta: { latestServerIndex: 3 },
          pages: {
            0: {
              "current-item-index": 99,
              items: [
                taskSlot("high-water-task-0", "High water 0"),
                taskSlot("high-water-task-1", "High water 1"),
              ],
              schema: 301,
            },
            2: {
              "current-item-index": 99,
              items: [taskSlot("high-water-task-2", "High water 2")],
              schema: 301,
            },
            3: {
              "current-item-index": 99,
              items: [],
              schema: 301,
            },
          },
        },
      },
    });

    const stub = accountStub("advances by returned slots");
    const response = await stub.fetch("https://account.local/sync");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      status: "partial",
      partialReason: "empty_page_before_head",
      serverHead: 99,
      endIndex: 3,
      pagesProcessed: 2,
      itemsProcessed: 3,
    });

    const requestedStartIndexes = fakeCloud.requests
      .map((request) => new URL(request.url))
      .filter((url) => url.pathname.endsWith("/items"))
      .map((url) => url.searchParams.get("start-index"));
    expect(requestedStartIndexes).toEqual(["0", "2", "3"]);

    const state = await inspect(stub);
    expect(state.cursor).toBe("3");
    expect(state.rawHistoryItems.map((item) => item.history_index)).toEqual([0, 1, 2]);
  });

  it("does not mark the final page partial when it crosses the item budget", async () => {
    const slot = Object.fromEntries(
      Array.from({ length: 5001 }, (_, index) => [
        `final-budget-task-${index}`,
        {
          t: HistoryOperation.Create,
          e: EntityType.Task,
          p: {
            tt: `Final budget task ${index}`,
            st: TaskSchedule.Inbox,
            ss: TaskStatus.Pending,
          },
        },
      ]),
    ) as HistorySlot;
    installFakeThingsCloud({
      historyKeys: ["final-item-budget-history"],
      histories: {
        "final-item-budget-history": historyFromSlots([slot]),
      },
    });

    const stub = accountStub(
      "does not mark the final page partial when it crosses the item budget",
    );
    const response = await stub.fetch("https://account.local/sync");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      status: "success",
      partialReason: null,
      endIndex: 1,
      pagesProcessed: 1,
      itemsProcessed: 5001,
      diagnostics: {
        budgets: {
          itemBudgetReached: false,
        },
      },
    });
  });

  it("bounds raw history retention after successful sync runs", async () => {
    installFakeThingsCloud({
      historyKeys: ["retention-history"],
      histories: {
        "retention-history": historyFromSlots([
          taskSlot("retained-0", "Retained 0"),
          taskSlot("retained-1", "Retained 1"),
          taskSlot("retained-2", "Retained 2"),
        ]),
      },
    });

    const stub = accountStub("bounds raw history retention after successful sync runs");
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO sync_state (key, value) VALUES ('raw_history_retention', '2')`,
      );
    });

    const response = await stub.fetch("https://account.local/sync");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      diagnostics: {
        retention: {
          maxRawHistoryRetention: 2,
          prunedRawHistoryItems: 1,
          retainedRawHistoryItems: 2,
        },
      },
    });

    const state = await inspect(stub);
    expect(state.rawHistoryItems.map((item) => item.history_index)).toEqual([1, 2]);
  });

  it("does not report success when a page is empty before the advertised head", async () => {
    installFakeThingsCloud({ historyKeys: ["early-empty"], histories: {
      "early-empty": { meta: { latestServerIndex: 3 }, pages: {
        0: { "current-item-index": 3, items: [] },
      } },
    } });
    const stub = accountStub("early-empty");
    const response = await stub.fetch("https://account.local/sync");
    expect(await response.json()).toMatchObject({ status: "partial", endIndex: 0,
      serverHead: 3, partialReason: "empty_page_before_head" });
    const read = await stub.fetch("https://account.local/internal/read-tool", {
      method: "POST", body: JSON.stringify({ name: "get_inbox", arguments: {} }),
    });
    expect(await read.json()).toMatchObject({ status: "sync_unavailable" });
  });

  it("projects UTF-8 note patches without dropping unchanged searchable text or reapplying an old patch", async () => {
    const original = "ä😀needle suffix";
    const changed = "ä😀changed suffix";
    installFakeThingsCloud({ historyKeys: ["note-patches"], histories: {
      "note-patches": historyFromSlots([
        { task: { t: 0, e: "Task6", p: { tt: "Task", st: 1, ss: 0,
          nt: { _t: "tx", t: 1, v: original, ch: crc32Utf8(original) } } } },
        { task: { t: 1, e: "Task6", p: { nt: { _t: "tx", t: 2,
          ps: [{ p: 6, l: 6, r: "changed", ch: crc32Utf8(changed) }] } } } },
        { task: { t: 1, e: "Task6", p: { tt: "Renamed task" } } },
      ]),
    } });
    const stub = accountStub("note-patches");
    expect((await stub.fetch("https://account.local/sync")).status).toBe(200);
    const found = await runInDurableObject(stub, (_instance, state) => {
      const notes = state.storage.sql.exec("SELECT notes_text, payload_json FROM tasks WHERE id = 'task'").toArray()[0];
      return { notes, result: runReadTool(state.storage.sql, "search_tasks", { query: "suffix" }, "UTC", { status: "cached" }) };
    });
    expect(found.notes?.notes_text).toBe(changed);
    expect(JSON.parse(String(found.notes?.payload_json)).nt.t).toBe(2);
    expect(found.result.tasks).toEqual(expect.arrayContaining([expect.objectContaining({ id: "task" })]));
  });

  it("rolls back the page and cursor when a note patch checksum is invalid", async () => {
    installFakeThingsCloud({ historyKeys: ["bad-note"], histories: {
      "bad-note": historyFromSlots([
        { task: { t: 0, e: "Task6", p: { tt: "Task", nt: "original" } } },
        { task: { t: 1, e: "Task6", p: { nt: { _t: "tx", t: 2,
          ps: [{ p: 0, l: 1, r: "X", ch: 1 }] } } } },
      ]),
    } });
    const stub = accountStub("bad-note");
    expect(await (await stub.fetch("https://account.local/sync")).json()).toMatchObject({
      ok: false, errorCode: "note_checksum_mismatch", endIndex: 0,
    });
    const state = await inspect(stub);
    expect(state.tasks).toHaveLength(0);
    expect(state.rawHistoryItems).toHaveLength(0);
    expect(state.cursor).toBe("0");
  });

  it("marks notes it cannot decode as unknown and keeps syncing", async () => {
    const markup = '<note xml:space="preserve"><b>formatted</b></note>';
    installFakeThingsCloud({ historyKeys: ["unknown-notes"], histories: {
      "unknown-notes": historyFromSlots([
        { created: { t: 0, e: "Task6", p: { tt: "Created", st: 1, ss: 0, nt: markup } } },
        { replaced: { t: 0, e: "Task6", p: { tt: "Replaced", st: 1, ss: 0,
          nt: { _t: "tx", t: 1, v: "Old", ch: crc32Utf8("Old") } } } },
        { replaced: { t: 1, e: "Task6", p: { nt: markup } } },
        { replaced: { t: 1, e: "Task6", p: { nt: { _t: "tx", t: 2,
          ps: [{ p: 0, l: 0, r: "x", ch: 0 }] } } } },
        { replaced: { t: 1, e: "Task6", p: { tt: "Renamed" } } },
        { restored: { t: 0, e: "Task6", p: { tt: "Restored", st: 1, ss: 0, nt: markup } } },
        { restored: { t: 1, e: "Task6", p: { nt: { _t: "tx", t: 1, v: "Fresh", ch: crc32Utf8("Fresh") } } } },
      ]),
    } });
    const stub = accountStub("unknown-notes");
    expect(await (await stub.fetch("https://account.local/sync")).json()).toMatchObject({
      ok: true, status: "success", endIndex: 7,
    });
    const state = await runInDurableObject(stub, (_instance, durable) => ({
      notes: durable.storage.sql.exec("SELECT id, notes_text FROM tasks ORDER BY id").toArray(),
      events: durable.storage.sql.exec("SELECT level, code FROM sync_events ORDER BY id").toArray(),
    }));
    expect(state.notes).toEqual([
      { id: "created", notes_text: null },
      { id: "replaced", notes_text: null },
      { id: "restored", notes_text: "Fresh" },
    ]);
    expect(state.events).toEqual([
      { level: "warn", code: "note_unsupported_note" },
      { level: "warn", code: "note_unsupported_note" },
      { level: "warn", code: "note_missing_note_base" },
      { level: "warn", code: "note_unsupported_note" },
    ]);
  });

  it("fails closed when the selected history disappears without reading a replacement at the old cursor", async () => {
    installFakeThingsCloud({ historyKeys: ["gone"], histories: {
      gone: historyFromSlots([taskSlot("old-task", "Old task")]),
    } });
    const stub = accountStub("gone-history");
    await stub.fetch("https://account.local/sync");
    const replacement = installFakeThingsCloud({ historyKeys: ["replacement"], histories: {
      replacement: historyFromSlots([taskSlot("new-task", "New task")]),
    } });
    const response = await stub.fetch("https://account.local/sync");
    expect(await response.json()).toMatchObject({ ok: false, errorCode: "history_rebuild_required", endIndex: 1 });
    expect(replacement.requests.some((request) => request.url.includes("history/replacement"))).toBe(false);
    const read = await stub.fetch("https://account.local/internal/read-tool", {
      method: "POST", body: JSON.stringify({ name: "get_inbox", arguments: {} }),
    });
    expect(await read.json()).toMatchObject({ status: "sync_unavailable", warning: "mirror_rebuild_required" });
  });

  it("rejects a regressed head rather than declaring a future cursor fresh", async () => {
    installFakeThingsCloud({ historyKeys: ["regressed"], histories: {
      regressed: historyFromSlots([taskSlot("old-task", "Old task")]),
    } });
    const stub = accountStub("regressed-history");
    await stub.fetch("https://account.local/sync");
    installFakeThingsCloud({ historyKeys: ["regressed"], histories: {
      regressed: historyFromSlots([]),
    } });
    expect(await (await stub.fetch("https://account.local/sync")).json()).toMatchObject({
      ok: false, errorCode: "history_rebuild_required", endIndex: 1, serverHead: 0,
    });
  });

  it("folds a legacy creation and canonical deletion as one identity", async () => {
    // Synthetic legacy UUID; its canonical form is derived, not copied from real data.
    const legacy = "0F0E0D0C-0B0A-4908-8706-050403020100";
    const canonical = normalizeThingsId(legacy);
    installFakeThingsCloud({ historyKeys: ["migrated-identities"], histories: {
      "migrated-identities": historyFromSlots([
        { [legacy]: { t: 0, e: "Task4", p: { tt: "Synthetic old project", tp: 1, st: 1, ss: 0 } } },
        { [canonical]: { t: 2, e: "Task6", p: {} } },
      ]),
    } });
    const stub = accountStub("migrated-identities");
    expect((await stub.fetch("https://account.local/sync")).status).toBe(200);
    const state = await inspect(stub);
    expect(state.tasks).toHaveLength(1);
    expect(state.tasks[0]).toMatchObject({ id: canonical, deleted_by_history_index: 1 });
    expect(state.defaultReadableTaskIds).toHaveLength(0);
  });

  it("keeps idle retention work constant when ten thousand raw slots are retained", async () => {
    installFakeThingsCloud({ historyKeys: ["idle-cost"], histories: {
      "idle-cost": { meta: { latestServerIndex: 10000 }, pages: {} },
    } });
    const stub = accountStub("idle-cost");
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(`INSERT INTO history_keys (id, latest_index, selected) VALUES ('idle-cost', 10000, 1)`);
      state.storage.sql.exec(`INSERT INTO sync_state (key, value) VALUES
        ('history_key_id', 'idle-cost'), ('server_index', '10000'), ('raw_history_count', '10000')`);
      state.storage.sql.exec(`WITH RECURSIVE n(x) AS (VALUES(0) UNION ALL SELECT x+1 FROM n WHERE x<9999)
        INSERT INTO raw_history_items (history_key_id, history_index, slot_id, payload_json)
        SELECT 'idle-cost', x, 'idle-cost:'||x, '{}' FROM n`);
    });
    const measured = await runInDurableObject(stub, async (_instance, state) => {
      const cursors: { rowsRead: number }[] = [];
      const sql = new Proxy(state.storage.sql, { get(target, property) {
        if (property !== "exec") return Reflect.get(target, property, target);
        return (query: string, ...bindings: unknown[]) => {
          const cursor = target.exec(query, ...bindings);
          cursors.push(cursor);
          return cursor;
        };
      } });
      const ctx = { storage: { sql, transactionSync: state.storage.transactionSync.bind(state.storage) } } as DurableObjectState;
      const result = await syncNow(ctx, { THINGS_EMAIL: "person@example.test",
        THINGS_PASSWORD: "correct horse battery staple", THINGS_BASE_URL: "https://things.test/version/1" }, "cost_measurement");
      return { result, rowsRead: cursors.reduce((total, cursor) => total + cursor.rowsRead, 0) };
    });
    expect(measured.rowsRead).toBeLessThan(100);
    expect(measured.result).toMatchObject({ status: "success", diagnostics: {
      retention: { prunedRawHistoryItems: 0, retainedRawHistoryItems: 10000 },
    } });
    const recordedCount = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec("SELECT value FROM sync_state WHERE key = 'raw_history_count'").toArray()[0]?.value);
    expect(recordedCount).toBe("10000");
  });
});

function accountStub(name: string): DurableObjectStub {
  const id = env.ACCOUNT.idFromName(`sync-test:${name}`);
  return env.ACCOUNT.get(id);
}

function historyFromSlots(slots: HistorySlot[]) {
  return {
    meta: { latestServerIndex: slots.length },
    pages: {
      0: {
        "current-item-index": slots.length - 1,
        items: slots,
        schema: 301,
      },
      [slots.length]: {
        "current-item-index": slots.length - 1,
        items: [],
        schema: 301,
      },
    },
  };
}

function pagedHistory(slots: HistorySlot[]) {
  const pages: Record<number, HistoryPageResponse> = {};
  slots.forEach((slot, index) => {
    pages[index] = {
      "current-item-index": index,
      items: [slot],
      schema: 301,
    };
  });
  pages[slots.length] = {
    "current-item-index": slots.length - 1,
    items: [],
    schema: 301,
  };
  return {
    meta: { latestServerIndex: slots.length },
    pages,
  };
}

function taskSlot(uuid: string, title: string): HistorySlot {
  return {
    [uuid]: {
      t: HistoryOperation.Create,
      e: EntityType.Task,
      p: {
        tt: title,
        st: TaskSchedule.Inbox,
        ss: TaskStatus.Pending,
      },
    },
  };
}

function areaSlot(uuid: string, title: string): HistorySlot {
  return {
    [uuid]: {
      t: HistoryOperation.Create,
      e: EntityType.Area,
      p: { tt: title },
    },
  };
}

function tagSlot(
  uuid: string,
  title: string,
  options: { parentTagId?: string; shortcut?: string } = {},
): HistorySlot {
  return {
    [uuid]: {
      t: HistoryOperation.Create,
      e: EntityType.Tag,
      p: {
        tt: title,
        pn: options.parentTagId === undefined ? [] : [options.parentTagId],
        sh: options.shortcut,
      },
    },
  };
}

function projectSlot(uuid: string, title: string): HistorySlot {
  return {
    [uuid]: {
      t: HistoryOperation.Create,
      e: EntityType.Task,
      p: {
        tt: title,
        tp: TaskType.Project,
        st: TaskSchedule.Anytime,
        ss: TaskStatus.Pending,
      },
    },
  };
}

async function inspect(stub: DurableObjectStub) {
  return runInDurableObject(stub, (_instance, state) => {
    const cursorRows = state.storage.sql
      .exec<{ value: string }>("SELECT value FROM sync_state WHERE key = 'server_index'")
      .toArray();
    const tasks = state.storage.sql
      .exec(
        `SELECT id, title, st, CAST(ss AS INTEGER) AS ss,
          CAST(sr AS INTEGER) AS sr, sr_iso,
          CAST(tir AS INTEGER) AS tir, tir_iso, tp, area_id,
          project_id, heading_id, tr, deleted_at, deleted_by_history_index
          FROM tasks ORDER BY id`,
      )
      .toArray();
    const defaultReadableTaskIds = state.storage.sql
      .exec<{ id: string }>(
        `SELECT id FROM tasks
          WHERE deleted_at IS NULL
            AND CAST(COALESCE(ss, 0) AS INTEGER) NOT IN (2, 3)
            AND COALESCE(tr, 0) = 0
          ORDER BY id`,
      )
      .toArray()
      .map((row) => row.id);
    const areas = state.storage.sql
      .exec("SELECT id, title, deleted_at FROM areas ORDER BY id")
      .toArray();
    const tags = state.storage.sql
      .exec("SELECT id, title, shortcut, parent_tag_id, deleted_at FROM tags ORDER BY id")
      .toArray();
    const checklistItems = state.storage.sql
      .exec("SELECT id, task_id, title, deleted_at FROM checklist_items ORDER BY id")
      .toArray();
    const taskTags = state.storage.sql
      .exec("SELECT task_id, tag_id FROM task_tags ORDER BY task_id, tag_id")
      .toArray();
    const events = state.storage.sql
      .exec("SELECT code, message FROM sync_events ORDER BY id")
      .toArray();
    const rawHistoryItems = state.storage.sql
      .exec("SELECT history_index, slot_id FROM raw_history_items ORDER BY history_index")
      .toArray();
    const runs = state.storage.sql
      .exec(
        `SELECT status, start_index, end_index, items_processed, pages_processed,
          error_code, diagnostics_json
          FROM sync_runs ORDER BY started_at, id`,
      )
      .toArray();

    return {
      areas,
      checklistItems,
      cursor: cursorRows[0]?.value,
      defaultReadableTaskIds,
      events,
      rawHistoryItems,
      runs,
      tags,
      taskTags,
      tasks,
    };
  });
}
