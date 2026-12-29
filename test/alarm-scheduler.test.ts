import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { AccountDurableObject } from "../src/account-do";
import {
  EntityType,
  HistoryOperation,
  TaskSchedule,
  TaskStatus,
  type HistoryPageResponse,
  type HistorySlot,
} from "../src/things/types";
import { installFakeThingsCloud } from "./helpers/fake-things-cloud";

const authHeaders = { authorization: "Bearer test-token" };

describe("milestone 7 alarm scheduler", () => {
  it("schedules an alarm on first account initialization", async () => {
    const stub = accountStub("initializes with an alarm");

    const response = await stub.fetch("https://account.local/status");
    expect(response.status).toBe(200);

    const alarm = await nextAlarm(stub);
    expect(alarm).not.toBeNull();
    expect(alarmDelay(alarm)).toBeGreaterThanOrEqual(270_000);
    expect(alarmDelay(alarm)).toBeLessThanOrEqual(330_000);
  });

  it("runs alarm syncs and reschedules normal intervals", async () => {
    installFakeThingsCloud({
      historyKeys: ["alarm-history"],
      histories: {
        "alarm-history": historyFromSlots([taskSlot("alarm-task", "Alarm task")]),
      },
    });
    const stub = accountStub("runs alarm syncs");

    await stub.fetch("https://account.local/status");
    await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);

    const state = await inspect(stub);
    const alarm = await nextAlarm(stub);
    expect(alarmDelay(alarm)).toBeGreaterThanOrEqual(270_000);
    expect(alarmDelay(alarm)).toBeLessThanOrEqual(330_000);
    expect(state.tasks).toEqual([{ id: "alarm-task" }]);
    expect(state.runs).toEqual([
      expect.objectContaining({
        trigger: "alarm",
        status: "success",
        items_processed: 1,
      }),
    ]);
  });

  it("reschedules partial syncs for a near follow-up", async () => {
    const slots = Array.from({ length: 51 }, (_, index) =>
      taskSlot(`partial-task-${index}`, `Partial task ${index}`),
    );
    installFakeThingsCloud({
      historyKeys: ["partial-history"],
      histories: {
        "partial-history": pagedHistory(slots),
      },
    });
    const stub = accountStub("partial sync follow-up");

    await stub.fetch("https://account.local/status");
    await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);

    const alarm = await nextAlarm(stub);
    expect(alarmDelay(alarm)).toBeGreaterThan(0);
    expect(alarmDelay(alarm)).toBeLessThanOrEqual(60_000);

    const state = await inspect(stub);
    expect(state.runs).toEqual([
      expect.objectContaining({
        trigger: "alarm",
        status: "partial",
        pages_processed: 50,
      }),
    ]);
  });

  it("follows a manual partial sync soon and marks its cache incomplete", async () => {
    const slots = Array.from({ length: 51 }, (_, index) =>
      taskSlot(`manual-partial-task-${index}`, `Manual partial task ${index}`),
    );
    const fakeCloud = installFakeThingsCloud({
      historyKeys: ["manual-partial-history"],
      histories: {
        "manual-partial-history": pagedHistory(slots),
      },
    });
    const stub = accountStub("manual partial sync follow-up");

    const sync = await stub.fetch("https://account.local/sync");
    expect(sync.status).toBe(200);
    await expect(sync.json()).resolves.toMatchObject({
      status: "partial",
      endIndex: 50,
      serverHead: 51,
    });

    const alarm = await nextAlarm(stub);
    expect(alarmDelay(alarm)).toBeGreaterThan(0);
    expect(alarmDelay(alarm)).toBeLessThanOrEqual(60_000);
    const requestsAfterSync = fakeCloud.requests.length;

    const readState = await runInDurableObject(stub, (instance) =>
      (instance as AccountDurableObject).getCachedReadStateForReadTools(),
    );
    expect(readState).toMatchObject({
      status: "cached_stale",
      freshness: { fresh: false, serverIndex: 50 },
      warning: "mirror_incomplete_background_sync_scheduled",
    });
    expect(fakeCloud.requests).toHaveLength(requestsAfterSync);
    expect(await nextAlarm(stub)).toBeLessThanOrEqual(alarm ?? 0);

    const read = await stub.fetch("https://account.local/internal/read-tool", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "get_inbox", arguments: {} }),
    });
    expect(read.status).toBe(200);
    const result = await read.json() as { status: string; tasks: unknown[]; warning: string };
    expect(result.status).toBe("cached_stale");
    expect(result.warning).toBe("mirror_incomplete_background_sync_scheduled");
    expect(result.tasks).toHaveLength(50);
    expect(fakeCloud.requests).toHaveLength(requestsAfterSync);
  });

  it("reschedules terminal auth failures slowly", async () => {
    installFakeThingsCloud({ verifyStatus: 401 });
    const stub = accountStub("terminal auth failure");

    await stub.fetch("https://account.local/status");
    await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);

    const alarm = await nextAlarm(stub);
    expect(alarmDelay(alarm)).toBeGreaterThan(60_000);

    const state = await inspect(stub);
    expect(state.runs).toEqual([
      expect.objectContaining({
        trigger: "alarm",
        status: "failed",
        error_code: "401",
      }),
    ]);

    const diagnosticsResponse = await stub.fetch("https://account.local/internal/diagnostics");
    expect(diagnosticsResponse.status).toBe(200);
    const diagnostics = (await diagnosticsResponse.json()) as Record<string, unknown>;
    expect(diagnostics).toMatchObject({
      config: { configured: true, redacted: true },
      lastSync: {
        status: "failed",
        errorCode: "401",
      },
      recentSyncErrors: [
        {
          source: "sync_runs",
          code: "401",
          count: 1,
          message:
            "Things Cloud rejected the configured credentials; rotate or re-enter the Worker secrets.",
        },
      ],
    });
    expect(JSON.stringify(diagnostics)).not.toContain("correct horse battery staple");
    expect(JSON.stringify(diagnostics)).not.toContain("person@example.test");
  });

  it("keeps alarm delivery idempotent when delivered more than once", async () => {
    installFakeThingsCloud({
      historyKeys: ["idempotent-alarm-history"],
      histories: {
        "idempotent-alarm-history": historyFromSlots([
          taskSlot("idempotent-alarm-task", "Stable alarm task"),
        ]),
      },
    });
    const stub = accountStub("idempotent alarm delivery");

    await stub.fetch("https://account.local/status");
    await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);
    await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);

    const state = await inspect(stub);
    expect(state.tasks).toEqual([{ id: "idempotent-alarm-task" }]);
    expect(state.rawHistoryItems).toEqual([
      { history_index: 0, slot_id: "idempotent-alarm-history:0" },
    ]);
    expect(state.runs).toEqual([
      expect.objectContaining({
        trigger: "alarm",
        status: "success",
        items_processed: 1,
      }),
      expect.objectContaining({
        trigger: "alarm",
        status: "success",
        items_processed: 0,
      }),
    ]);
  });

  it("returns protected redacted diagnostics", async () => {
    installFakeThingsCloud({
      historyKeys: ["diagnostics-history"],
      histories: {
        "diagnostics-history": historyFromSlots([
          taskSlot("diagnostics-task", "Do not expose this title"),
        ]),
      },
    });

    const unauthorized = await SELF.fetch("https://worker.local/internal/diagnostics");
    expect(unauthorized.status).toBe(401);

    const sync = await SELF.fetch("https://worker.local/internal/sync", {
      headers: authHeaders,
    });
    expect(sync.status).toBe(200);

    const response = await SELF.fetch("https://worker.local/internal/diagnostics", {
      headers: authHeaders,
    });
    expect(response.status).toBe(200);
    const diagnostics = await response.json() as Record<string, unknown>;
    expect(diagnostics).toMatchObject({
      ok: true,
      config: { configured: true },
      selectedHistoryKey: "diagnostics-history",
      cursor: { serverIndex: 1 },
      lastSync: {
        status: "success",
        counts: {
          itemsProcessed: 1,
          pagesProcessed: 1,
        },
        errorCode: null,
      },
      rowCounts: {
        tasks: 1,
        areas: 0,
        tags: 0,
        checklistItems: 0,
      },
      rawHistoryRetention: { count: 1 },
      freshness: {
        fresh: true,
        serverIndex: 1,
      },
      syncInProgress: false,
    });
    expect(typeof diagnostics.nextAlarmTime).toBe("number");
    expect(JSON.stringify(diagnostics)).not.toContain("Do not expose this title");
    expect(JSON.stringify(diagnostics)).not.toContain("correct horse battery staple");
    expect(JSON.stringify(diagnostics)).not.toContain("person@example.test");
  });

  it("does not call Things Cloud for fresh cached reads", async () => {
    const fakeCloud = installFakeThingsCloud({
      historyKeys: ["fresh-read-history"],
      histories: {
        "fresh-read-history": historyFromSlots([
          taskSlot("fresh-read-task", "Fresh read task"),
        ]),
      },
    });
    const stub = accountStub("fresh cached read");

    const sync = await stub.fetch("https://account.local/sync");
    expect(sync.status).toBe(200);
    const requestsAfterSync = fakeCloud.requests.length;

    const readState = await runInDurableObject(stub, (instance) =>
      (instance as AccountDurableObject).getCachedReadStateForReadTools(),
    );

    expect(readState).toMatchObject({
      status: "cached",
      freshness: {
        fresh: true,
        serverIndex: 1,
      },
    });
    expect(fakeCloud.requests).toHaveLength(requestsAfterSync);
  });

  it("keeps a ten-minute Retry-After deadline when stale reads request an earlier alarm", async () => {
    installFakeThingsCloud({ historyKeys: ["backoff"], histories: {
      backoff: historyFromSlots([taskSlot("task", "Task")]),
    } });
    const stub = accountStub("retry-after-floor");
    await stub.fetch("https://account.local/sync");
    installFakeThingsCloud({ failures: [{ pathIncludes: "/account/", times: 1, status: 429, retryAfter: "600" }] });
    await stub.fetch("https://account.local/sync");
    const deadline = await nextAlarm(stub);
    expect(alarmDelay(deadline)).toBeGreaterThanOrEqual(599000);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE sync_runs SET finished_at = '2000-01-01 00:00:00' WHERE status = 'success'");
    });
    await runInDurableObject(stub, (instance) =>
      (instance as AccountDurableObject).getCachedReadStateForReadTools());
    expect(await nextAlarm(stub)).toBe(deadline);
  });
});

function accountStub(name: string): DurableObjectStub {
  const id = env.ACCOUNT.idFromName(`alarm-test:${name}`);
  return env.ACCOUNT.get(id);
}

async function nextAlarm(stub: DurableObjectStub): Promise<number | null> {
  return runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
}

function alarmDelay(alarm: number | null): number {
  expect(alarm).not.toBeNull();
  return (alarm ?? 0) - Date.now();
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

async function inspect(stub: DurableObjectStub) {
  return runInDurableObject(stub, (_instance, state) => {
    const tasks = state.storage.sql
      .exec<{ id: string }>("SELECT id FROM tasks WHERE deleted_at IS NULL ORDER BY id")
      .toArray();
    const rawHistoryItems = state.storage.sql
      .exec<{ history_index: number; slot_id: string }>(
        "SELECT history_index, slot_id FROM raw_history_items ORDER BY history_index",
      )
      .toArray();
    const runs = state.storage.sql
      .exec(
        `SELECT trigger, status, items_processed, pages_processed, error_code
          FROM sync_runs ORDER BY rowid`,
      )
      .toArray();

    return {
      rawHistoryItems,
      runs,
      tasks,
    };
  });
}
