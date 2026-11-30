import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";

const authJsonHeaders = {
  authorization: "Bearer test-token",
  "content-type": "application/json",
};

const initializeRequest = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "vitest", version: "0.0.0" },
  },
};

describe("milestone 8 read tools", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns only open, non-deleted, unscheduled, unlisted inbox tasks", async () => {
    await seedDefaultMirror([
      task({ id: "inbox-open", title: "Inbox open" }),
      task({ id: "inbox-deleted", title: "Deleted", deleted_at: "2026-01-01 00:00:00" }),
      task({ id: "inbox-completed", title: "Completed", ss: 3 }),
      task({ id: "inbox-cancelled", title: "Cancelled", ss: 2 }),
      task({ id: "inbox-trashed", title: "Trashed", tr: 1 }),
      task({ id: "inbox-area", title: "Area child", area_id: "area-a" }),
      task({ id: "inbox-project", title: "Project child", project_id: "project-a" }),
      task({ id: "inbox-heading", title: "Heading child", heading_id: "heading-a" }),
      task({ id: "inbox-scheduled", title: "Scheduled", st: 2, sr_iso: "2026-06-30T08:00:00.000Z" }),
      task({ id: "inbox-today", title: "Today", st: 1, tir_iso: "2026-06-28T08:00:00.000Z" }),
    ]);

    const result = await callTool("get_inbox");

    expect(taskIds(result)).toEqual(["inbox-open"]);
    expectFreshness(result);
  });

  it("returns Today tasks from tir_iso and local scheduled date", async () => {
    await setReadTestTime("2026-06-28T09:00:00.000Z");
    await seedDefaultMirror([
      task({ id: "today-indexed", title: "Today indexed", st: 1, tir_iso: "2026-06-28T08:00:00.000Z", ti: 2 }),
      task({ id: "today-scheduled", title: "Today scheduled", st: 1, sr_iso: "2026-06-28T14:00:00.000Z", ti: 1 }),
      task({ id: "today-overdue", title: "Today overdue", st: 2, sr_iso: "2026-06-27T14:00:00.000Z", ti: 3 }),
      task({ id: "not-today", title: "Not today", st: 2, sr_iso: "2026-06-29T14:00:00.000Z" }),
      task({ id: "deleted-today", title: "Deleted today", st: 1, tir_iso: "2026-06-28T08:00:00.000Z", deleted_at: "2026-01-01 00:00:00" }),
      task({ id: "completed-today", title: "Completed today", st: 1, tir_iso: "2026-06-28T08:00:00.000Z", ss: 3 }),
      task({ id: "cancelled-today", title: "Cancelled today", st: 1, tir_iso: "2026-06-28T08:00:00.000Z", ss: 2 }),
    ]);

    const result = await callTool("get_today");

    expect(taskIds(result)).toEqual([
      "today-scheduled",
      "today-indexed",
      "today-overdue",
    ]);
    expectFreshness(result);
  });

  it("uses THINGS_TIMEZONE for Today date boundaries", async () => {
    await setReadTestTime("2026-06-28T22:30:00.000Z");
    await seedDefaultMirror([
      task({
        id: "berlin-today",
        title: "Berlin today",
        st: 1,
        sr_iso: "2026-06-29T00:30:00.000Z",
      }),
    ]);

    const result = await callTool("get_today");

    expect(taskIds(result)).toEqual(["berlin-today"]);
    expectFreshness(result);
  });

  it("returns future dated tasks from both scheduling states", async () => {
    await setReadTestTime("2026-06-28T09:00:00.000Z");
    await seedDefaultMirror([
      task({ id: "upcoming-open", title: "Upcoming", st: 2, sr_iso: "2026-06-30T08:00:00.000Z" }),
      task({ id: "upcoming-far", title: "Far future", st: 2, sr_iso: "2026-08-30T08:00:00.000Z" }),
      task({ id: "upcoming-anytime", title: "Anytime future", st: 1, sr_iso: "2026-06-30T08:00:00.000Z" }),
      task({ id: "upcoming-someday", title: "Someday", st: 2 }),
      task({ id: "upcoming-today", title: "Already today", st: 2, tir_iso: "2026-06-28T08:00:00.000Z" }),
      task({ id: "upcoming-deleted", title: "Deleted", sr_iso: "2026-06-30T11:00:00.000Z", deleted_at: "2026-01-01 00:00:00" }),
      task({ id: "upcoming-completed", title: "Completed", sr_iso: "2026-06-30T12:00:00.000Z", ss: 3 }),
      task({ id: "upcoming-cancelled", title: "Cancelled", sr_iso: "2026-06-30T13:00:00.000Z", ss: 2 }),
    ]);

    const result = await callTool("get_upcoming");

    expect(taskIds(result)).toEqual(["upcoming-anytime", "upcoming-open", "upcoming-far"]);
    expect(result).toMatchObject({
      recurringPreviewCount: 0,
      recurrenceCoverage: "stored_next_occurrence_only",
    });
    expectFreshness(result);
  });

  it("uses the Berlin day boundary for future recurring previews", async () => {
    await setReadTestTime("2026-06-28T22:30:00.000Z"); // June 29 in Berlin
    const rule = JSON.stringify({ rr: { fu: 16, fa: 1 }, icp: false });
    await seedDefaultMirror([
      task({ id: "local-today", title: "Already today", st: 2, tir_iso: "2026-06-28T22:00:00.000Z", payload_json: rule }),
      task({ id: "local-tomorrow", title: "Tomorrow preview", st: 2, tir_iso: "2026-06-29T22:00:00.000Z", payload_json: rule }),
      task({ id: "paused-tomorrow", title: "Paused preview", st: 2, tir_iso: "2026-06-29T22:00:00.000Z", payload_json: JSON.stringify({ rr: { fu: 16, fa: 1 }, icp: true }) }),
    ]);

    expect(taskIds(await callTool("get_today"))).toEqual([]);
    expect(taskIds(await callTool("get_upcoming"))).toEqual(["local-tomorrow"]);
    expect(await callTool("get_overview")).toMatchObject({
      totals: { today: 0, upcoming: 1 },
    });
  });

  it("reports sb=1 Today tasks as tonight, not someday", async () => {
    await setReadTestTime("2026-06-28T09:00:00.000Z");
    await seedDefaultMirror([
      task({ id: "today-tonight", title: "Tonight", st: 1, tir_iso: "2026-06-28T08:00:00.000Z", sb: 1 }),
    ]);

    const result = await callTool("get_today");

    expect(tasks(result)[0]).toMatchObject({
      id: "today-tonight",
      tonight: true,
    });
    expect(tasks(result)[0]).not.toHaveProperty("someday");
  });

  it("searches task titles and note text with a hard limit of 50", async () => {
    const matchingTasks = Array.from({ length: 55 }, (_, index) =>
      task({
        id: `search-${index.toString().padStart(2, "0")}`,
        title: index === 0 ? "Needle title" : `Task ${index}`,
        payload_json: JSON.stringify({ nt: "needle note" }),
      }),
    );
    await seedDefaultMirror([
      ...matchingTasks,
      task({ id: "search-deleted", title: "Needle deleted", deleted_at: "2026-01-01 00:00:00" }),
      task({ id: "search-completed", title: "Needle completed", ss: 3 }),
      task({ id: "search-cancelled", title: "Needle cancelled", ss: 2 }),
    ]);

    const result = await callTool("search_tasks", { query: "needle", limit: 50 });

    expect(tasks(result)).toHaveLength(50);
    expect(taskIds(result)).toContain("search-00");
    expect(taskIds(result)).not.toContain("search-deleted");
    expect(taskIds(result)).not.toContain("search-completed");
    expect(taskIds(result)).not.toContain("search-cancelled");
    expectFreshness(result);
  });

  it("shows the next unpaused recurring preview in Upcoming only", async () => {
    await setReadTestTime("2026-06-28T09:00:00.000Z");
    const templatePayload = JSON.stringify({ rr: { fu: 16, fa: 1 }, rt: [], icp: false });
    const instancePayload = (templateId: string) => JSON.stringify({ rt: [templateId] });
    await seedDefaultMirror([
      task({ id: "today-template", title: "Recurring Today", st: 1, tir_iso: "2026-06-28T08:00:00.000Z", payload_json: templatePayload }),
      task({ id: "today-instance", title: "Recurring Today", st: 1, tir_iso: "2026-06-28T08:00:00.000Z", payload_json: instancePayload("today-template") }),
      task({ id: "inbox-template", title: "Recurring Inbox", payload_json: templatePayload }),
      task({ id: "inbox-instance", title: "Recurring Inbox", payload_json: instancePayload("inbox-template") }),
      task({ id: "upcoming-template", title: "Recurring Upcoming", st: 2, tir_iso: "2026-07-01T08:00:00.000Z", payload_json: templatePayload }),
      task({ id: "upcoming-instance", title: "Recurring Upcoming", st: 2, tir_iso: "2026-06-30T08:00:00.000Z", payload_json: instancePayload("upcoming-template") }),
      task({ id: "paused-template", title: "Recurring Paused", st: 2, tir_iso: "2026-07-01T08:00:00.000Z", payload_json: JSON.stringify({ rr: { fu: 16, fa: 1 }, icp: true }) }),
      task({ id: "linked-template", title: "Recurring Linked", st: 2, tir_iso: "2026-07-03T08:00:00.000Z", payload_json: JSON.stringify({ rr: { fu: 256, fa: 1 }, rt: ["prior-instance"], icp: false }) }),
      task({ id: "future-anytime", title: "Future dated", st: 1, tir_iso: "2026-07-04T08:00:00.000Z" }),
      task({ id: "plain-null-rule", title: "Plain task", payload_json: JSON.stringify({ rr: null, rt: [] }) }),
      task({ id: "recurring-project-template", title: "Recurring Project", tp: 1, st: 2, tir_iso: "2026-07-02T08:00:00.000Z", payload_json: templatePayload }),
      task({ id: "recurring-project-instance", title: "Recurring Project", tp: 1, payload_json: instancePayload("recurring-project-template") }),
      task({ id: "project-child-template", title: "Recurring Child", project_id: "recurring-project-instance", payload_json: templatePayload }),
      task({ id: "project-child-instance", title: "Recurring Child", project_id: "recurring-project-instance", payload_json: instancePayload("project-child-template") }),
    ]);

    expect(taskIds(await callTool("get_today"))).toEqual(["today-instance"]);
    expect(taskIds(await callTool("get_inbox")).sort()).toEqual(["inbox-instance", "plain-null-rule"]);
    const upcoming = await callTool("get_upcoming");
    expect(taskIds(upcoming)).toEqual([
      "upcoming-instance", "upcoming-template", "recurring-project-template",
      "linked-template", "future-anytime",
    ]);
    expect(upcoming).toMatchObject({
      recurringPreviewCount: 3,
      recurrenceCoverage: "stored_next_occurrence_only",
    });
    expect(tasks(upcoming).find((item) => item.id === "upcoming-template")).toMatchObject({
      recurrencePreview: true,
      templateId: "upcoming-template",
    });
    expect(tasks(upcoming).find((item) => item.id === "recurring-project-template")).toMatchObject({
      recurrencePreview: true,
      itemType: "project",
    });
    expect(tasks(upcoming).find((item) => item.id === "upcoming-instance")).not.toHaveProperty("recurrencePreview");
    expect(taskIds(await callTool("search_tasks", { query: "Recurring" })).sort()).toEqual([
      "inbox-instance", "project-child-instance", "today-instance", "upcoming-instance",
    ]);
    expect(await callTool("get_overview")).toMatchObject({
      totals: { inbox: 2, today: 1, upcoming: 5, projects: 1 },
    });
    expect(projects(await callTool("get_projects")).map((project) => [
      project.id, project.openTaskCount,
    ])).toEqual([["recurring-project-instance", 1]]);
  });

  it("returns projects ordered by ix with open task counts", async () => {
    await seedDefaultMirror([
      task({ id: "project-later", title: "Later", tp: 1, ix: "2" }),
      task({ id: "project-first", title: "First", tp: 1, ix: "1" }),
      task({ id: "first-open-a", title: "Open A", project_id: "project-first" }),
      task({ id: "first-open-b", title: "Open B", project_id: "project-first" }),
      task({ id: "first-done", title: "Done", project_id: "project-first", ss: 3 }),
      task({ id: "heading-first", title: "Heading", tp: 2, project_id: "project-first" }),
      task({ id: "first-heading-open", title: "Open via heading", heading_id: "heading-first" }),
      task({ id: "later-open", title: "Later open", project_id: "project-later" }),
      task({ id: "project-deleted", title: "Deleted project", tp: 1, ix: "0", deleted_at: "2026-01-01 00:00:00" }),
      task({ id: "project-completed", title: "Completed project", tp: 1, ix: "3", ss: 3 }),
      task({ id: "project-cancelled", title: "Cancelled project", tp: 1, ix: "4", ss: 2 }),
    ]);

    const result = await callTool("get_projects");

    expect(projects(result).map((project) => [project.id, project.openTaskCount])).toEqual([
      ["project-first", 3],
      ["project-later", 1],
    ]);
    expectFreshness(result);
  });

  it("counts each task once when both its project and heading point to the same project", async () => {
    await seedDefaultMirror([
      task({ id: "project-a", title: "Project A", tp: 1 }),
      task({ id: "project-b", title: "Project B", tp: 1 }),
      task({ id: "heading-a", title: "Heading A", tp: 2, project_id: "project-a" }),
      task({ id: "both-links", title: "Both links", project_id: "project-a", heading_id: "heading-a" }),
      task({ id: "heading-only", title: "Heading only", heading_id: "heading-a" }),
      task({ id: "cross-project", title: "Cross project", project_id: "project-b", heading_id: "heading-a" }),
      task({ id: "done-via-heading", title: "Done", heading_id: "heading-a", ss: 3 }),
    ]);

    const result = await callTool("get_projects");

    expect(Object.fromEntries(projects(result).map((project) => [project.id, project.openTaskCount]))).toEqual({
      "project-a": 2,
      "project-b": 1,
    });
  });

  it("includes freshness metadata on overview responses", async () => {
    await setReadTestTime("2026-06-28T09:00:00.000Z");
    await seedDefaultMirror([
      task({ id: "overview-inbox", title: "Inbox" }),
      task({ id: "overview-today", title: "Today", st: 1, tir_iso: "2026-06-28T08:00:00.000Z" }),
      task({ id: "overview-upcoming", title: "Upcoming", st: 2, sr_iso: "2026-06-30T08:00:00.000Z" }),
      task({ id: "overview-far-upcoming", title: "Upcoming later", st: 2, sr_iso: "2026-08-30T08:00:00.000Z" }),
      task({ id: "overview-project", title: "Project", tp: 1 }),
    ]);

    const result = await callTool("get_overview");

    expect(result).toMatchObject({
      syncedAt: expect.any(String),
      serverIndex: 123,
      stalenessSeconds: expect.any(Number),
      totals: { inbox: 1, today: 1, upcoming: 2, projects: 1 },
    });
    expect(result).not.toHaveProperty("source");
  });

  it("returns redacted sync diagnostics through the MCP read tool", async () => {
    await seedDefaultMirror([
      task({ id: "diagnostic-open", title: "Private diagnostic title" }),
      task({
        id: "diagnostic-deleted",
        title: "Deleted private title",
        deleted_at: "2026-01-01 00:00:00",
      }),
    ]);
    const id = env.ACCOUNT.idFromName("default");
    const stub = env.ACCOUNT.get(id);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO sync_events (run_id, level, code, message)
          VALUES (
            'read-test-run',
            'warn',
            'unknown_item_kind',
            'Private diagnostic title from person@example.test'
          )`,
      );
    });

    const result = await callTool("get_sync_status");
    const serialized = JSON.stringify(result);

    expect(result).toMatchObject({
      ok: true,
      config: { configured: true, redacted: true },
      selectedHistory: {
        id: "read-test-history",
        latestIndex: 130,
        selected: true,
      },
      cursor: { serverIndex: 123, serverHead: 130, lag: 7 },
      lastSync: {
        trigger: "manual",
        status: "success",
        counts: { itemsProcessed: 2, pagesProcessed: 1 },
        errorCode: null,
      },
      pageCounts: {
        lastRun: 1,
        recentRuns: 1,
        successfulRuns: 1,
      },
      itemKindDistribution: {
        tasks: 1,
        projects: 0,
        rawHistoryItems: 1,
        unknownItems: 1,
      },
      tableCounts: {
        tasks: 2,
        raw_history_items: 1,
        sync_events: 1,
        sync_runs: 1,
      },
      rawHistoryRetention: {
        count: 1,
        maxRetained: 10_000,
        withinLimit: true,
        earliestHistoryIndex: 0,
        latestHistoryIndex: 0,
      },
      softDeletes: { tasks: 1 },
      classifier: {
        unknownItemKinds: 1,
        orphanedChecklistItems: 0,
        orphanedTaskTagLinks: 0,
      },
      freshness: {
        serverIndex: 123,
      },
      recentSyncErrors: [
        {
          source: "sync_events",
          level: "warn",
          code: "unknown_item_kind",
          count: 1,
        },
      ],
    });
    expect(result.storage).toMatchObject({
      approximateBytes: expect.any(Number),
    });
    expect(typeof result.syncInProgress).toBe("boolean");
    expect(serialized).not.toContain("Private diagnostic title");
    expect(serialized).not.toContain("Deleted private title");
    expect(serialized).not.toContain("person@example.test");
  });
});

async function initializeMcp(): Promise<string> {
  const response = await SELF.fetch("https://worker.local/mcp", {
    method: "POST",
    headers: authJsonHeaders,
    body: JSON.stringify(initializeRequest),
  });

  const sessionId = response.headers.get("mcp-session-id");
  expect(response.status).toBe(200);
  expect(sessionId).toBeTruthy();
  return sessionId ?? "";
}

async function callTool(name: string, args: Record<string, unknown> = {}) {
  const sessionId = await initializeMcp();
  const response = await SELF.fetch("https://worker.local/mcp", {
    method: "POST",
    headers: { ...authJsonHeaders, "mcp-session-id": sessionId },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });

  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    result: { structuredContent: Record<string, unknown> };
  };
  return body.result.structuredContent;
}

async function setReadTestTime(iso: string): Promise<void> {
  // Native Durable Object alarms use the real clock. Initialize before moving
  // Date.now() into the past so the constructor does not schedule a due alarm.
  const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName("default"));
  await stub.fetch("https://account.local/status");
  vi.useFakeTimers();
  vi.setSystemTime(new Date(iso));
}

async function seedDefaultMirror(rows: TaskSeed[]): Promise<void> {
  const alarmNotBefore = vi.getRealSystemTime() + 60_000;
  const id = env.ACCOUNT.idFromName("default");
  const stub = env.ACCOUNT.get(id);
  await stub.fetch("https://account.local/status");
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.transactionSync(() => {
      for (const table of [
        "task_tags",
        "checklist_items",
        "tasks",
        "areas",
        "tags",
        "raw_history_items",
        "history_keys",
        "sync_events",
        "sync_runs",
        "sync_state",
      ]) {
        state.storage.sql.exec(`DELETE FROM ${table}`);
      }

      // This fixture deliberately lags its head. Keep stale-read follow-ups on
      // the native real-time alarm clock while queries use a fixed calendar date.
      state.storage.sql.exec(
        "INSERT INTO sync_state (key, value) VALUES ('sync_not_before', ?)",
        String(alarmNotBefore),
      );
      state.storage.sql.exec(
        `INSERT INTO sync_state (key, value, updated_at)
          VALUES ('server_index', '123', CURRENT_TIMESTAMP)`,
      );
      state.storage.sql.exec(
        `INSERT INTO sync_state (key, value, updated_at)
          VALUES ('history_key_id', 'read-test-history', CURRENT_TIMESTAMP)`,
      );
      state.storage.sql.exec(
        `INSERT INTO sync_state (key, value, updated_at)
          VALUES ('raw_history_retention', '10000', CURRENT_TIMESTAMP)`,
      );
      state.storage.sql.exec(
        `INSERT INTO history_keys (id, latest_index, selected, updated_at)
          VALUES ('read-test-history', 130, 1, CURRENT_TIMESTAMP)`,
      );
      state.storage.sql.exec(
        `INSERT INTO raw_history_items
          (history_key_id, history_index, slot_id, payload_json)
          VALUES ('read-test-history', 0, 'read-test-history:0', '{}')`,
      );
      state.storage.sql.exec(
        `INSERT INTO sync_runs
          (id, trigger, status, started_at, finished_at, history_key_id,
            start_index, end_index, items_processed, pages_processed, diagnostics_json)
          VALUES ('read-test-run', 'manual', 'success',
            '2026-06-28 08:59:00', '2026-06-28 09:00:00',
            'read-test-history', 0, 123, ?, 1,
            '{"requests":[],"unknownItems":0,"retention":{"maxRawHistoryRetention":10000,"prunedRawHistoryItems":0,"retainedRawHistoryItems":1},"budgets":{"pageBudgetReached":false,"itemBudgetReached":false,"durationBudgetReached":false}}')`,
        rows.length,
      );

      for (const row of rows) {
        state.storage.sql.exec(
          `INSERT INTO tasks
            (id, title, st, sr_iso, tir_iso, ti, sb, ss, tp, deadline,
              area_id, project_id, heading_id, tr, payload_json, deleted_at, ix)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          row.id,
          row.title,
          row.st,
          row.sr_iso,
          row.tir_iso,
          row.ti,
          row.sb,
          row.ss,
          row.tp,
          row.deadline,
          row.area_id,
          row.project_id,
          row.heading_id,
          row.tr,
          row.payload_json,
          row.deleted_at,
          row.ix,
        );
      }
    });
  });
}

function task(overrides: Partial<TaskSeed> & { id: string; title: string }): TaskSeed {
  const { id, title, ...rest } = overrides;
  return {
    area_id: null,
    deadline: null,
    deleted_at: null,
    id,
    ix: null,
    payload_json: "{}",
    heading_id: null,
    project_id: null,
    sb: 0,
    sr_iso: null,
    ss: 0,
    st: 0,
    ti: null,
    tir_iso: null,
    title,
    tp: 0,
    tr: 0,
    ...rest,
  };
}

function tasks(result: Record<string, unknown>): Array<Record<string, unknown>> {
  return result.tasks as Array<Record<string, unknown>>;
}

function taskIds(result: Record<string, unknown>): string[] {
  return tasks(result).map((row) => row.id as string);
}

function projects(result: Record<string, unknown>): Array<Record<string, unknown>> {
  return result.projects as Array<Record<string, unknown>>;
}

function expectFreshness(result: Record<string, unknown>): void {
  expect(result).toMatchObject({
    syncedAt: expect.any(String),
    serverIndex: 123,
    stalenessSeconds: expect.any(Number),
  });
  expect(result).not.toHaveProperty("source");
}

interface TaskSeed {
  id: string;
  title: string;
  st: number;
  sr_iso: string | null;
  tir_iso: string | null;
  ti: number | null;
  sb: number;
  ss: number | null;
  tp: number;
  tr: number;
  deadline: string | null;
  area_id: string | null;
  project_id: string | null;
  heading_id: string | null;
  payload_json: string;
  deleted_at: string | null;
  ix: string | null;
}
