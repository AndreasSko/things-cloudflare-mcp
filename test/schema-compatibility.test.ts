import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { runLiveWriteTool, type WriteToolRequest } from "../src/tools/write";
import { type HistoryPageResponse, type HistorySlot } from "../src/things/types";
import { installFakeThingsCloud, FAKE_THINGS_BASE_URL, FAKE_THINGS_EMAIL, FAKE_THINGS_PASSWORD } from "./helpers/fake-things-cloud";

const liveEnv = { THINGS_BASE_URL: FAKE_THINGS_BASE_URL, THINGS_EMAIL: FAKE_THINGS_EMAIL, THINGS_PASSWORD: FAKE_THINGS_PASSWORD };
const create = (commandId: string): WriteToolRequest => ({
  name: "create_task", arguments: { commandId, title: "Synthetic canary" }, safety: {},
});

async function fixture(commitSchema = 1) {
  const history: { meta: { "latest-server-index": number; schema?: number }; pages: Record<number, HistoryPageResponse> } = {
    meta: { "latest-server-index": 1 },
    pages: {
      0: { "current-item-index": 1, schema: 301, items: [{
        first: { t: 0, e: "Task6", p: { tt: "First", tp: 0, ss: 0, st: 1 } },
        second: { t: 0, e: "Task6", p: { tt: "Second", tp: 0, ss: 0, st: 1 } },
      }] },
      1: { "current-item-index": 1, schema: 301, items: [] },
    },
  };
  const cloud = installFakeThingsCloud({ histories: { "active-history": history }, applyCommits: true, commitSchema });
  const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(`compatibility-${crypto.randomUUID()}`));
  expect(await sync(stub)).toMatchObject({ ok: true, endIndex: 1 });

  function append(slot: HistorySlot, schema = 301) {
    const index = history.meta["latest-server-index"];
    history.meta["latest-server-index"] = index + 1;
    history.pages[index] = { "current-item-index": index + 1, schema, items: [slot] };
    history.pages[index + 1] = { "current-item-index": index + 1, schema: 301, items: [] };
  }
  return { stub, history, cloud, append };
}

type Stub = ReturnType<typeof env.ACCOUNT.get>;
const sync = async (stub: Stub) => (await stub.fetch("https://account.local/sync")).json();
const diagnostics = async (stub: Stub) => (await stub.fetch("https://account.local/internal/diagnostics")).json();
async function write(stub: Stub, req: WriteToolRequest, dryRun = false) {
  return (await stub.fetch("https://account.local/internal/write-tool", {
    method: "POST", body: JSON.stringify({ ...req, env: liveEnv, dryRun }),
  })).json();
}
const blocked = { isError: true, error: { code: "write_compatibility_blocked" } };

describe("fail-closed Things Cloud write compatibility", () => {
  it.each([
    { historyKeys: ["active-history", null] },
    { historyKeys: { keys: "active-history" } },
    { historyKeys: { keys: null } },
  ])("rejects malformed history-key envelope %# before fallback", async ({ historyKeys }) => {
    const cloud = installFakeThingsCloud({ historyKeys: historyKeys as unknown as string[] });
    const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(crypto.randomUUID()));
    expect(await write(stub, create("bad-keys"))).toMatchObject(blocked);
    expect(await diagnostics(stub)).toMatchObject({
      lastSync: { diagnostics: { compatibilityIssue: { endpoint: "history_keys", problem: "envelope" } } },
    });
    expect(cloud.commits).toHaveLength(0);
  });

  it("blocks incompatible history-key discovery before the first write", async () => {
    const historyKeys = { keys: ["active-history"], schema: 2 };
    const cloud = installFakeThingsCloud({ historyKeys });
    const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(crypto.randomUUID()));
    expect(await write(stub, create("discovery"))).toMatchObject(blocked);
    expect(await diagnostics(stub)).toMatchObject({ writeCompatibility: { reason: "unsupported_history_schema" } });
    expect(cloud.commits).toHaveLength(0);
  });

  it("preserves uncertainty and blocks further POSTs after an incompatible commit response", async () => {
    const { stub, cloud } = await fixture(2);
    const command = create("uncertain");
    expect(await write(stub, command)).toMatchObject({ status: "outcome_unknown" });
    expect(await diagnostics(stub)).toMatchObject({ writeCompatibility: { reason: "unsupported_history_schema" } });
    expect(await write(stub, command)).toMatchObject({ status: "outcome_unknown", idempotentReplay: true });
    expect(await write(stub, create("another"))).toMatchObject({ error: { code: "write_uncertainty_unresolved" } });
    // Simulate an operator confirming the applied command. The independent block must survive.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE operation_log SET status='committed' WHERE command_id='uncertain'");
    });
    expect(await write(stub, create("after-reconciliation"))).toMatchObject(blocked);
    expect(cloud.commits).toHaveLength(1);
  });

  it("replays live-format Task7 and checklist changes and accepts an empty 301 page", async () => {
    const { stub, append } = await fixture();
    append({ first: { t: 1, e: "Task7", p: { tt: "Updated" } },
      child: { t: 0, e: "ChecklistItem3", p: { tt: "Step", ts: ["first"] } } });
    expect(await sync(stub)).toMatchObject({ ok: true, endIndex: 2, itemsProcessed: 2 });
    expect(await sync(stub)).toMatchObject({ ok: true, endIndex: 2, itemsProcessed: 0 });
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      expect(sql.exec("SELECT title FROM tasks WHERE id = 'first' AND deleted_at IS NULL").toArray())
        .toEqual([{ title: "Updated" }]);
      expect(sql.exec("SELECT title, task_id FROM checklist_items WHERE id = 'child' AND deleted_at IS NULL").toArray())
        .toEqual([{ title: "Step", task_id: "first" }]);
    });
    expect(await diagnostics(stub)).toMatchObject({ writeCompatibility: { blocked: false }, freshness: { fresh: true } });
  });

  it("keeps legacy schema 1 pages readable", async () => {
    const { stub, history } = await fixture();
    history.pages[1]!.schema = 1;
    expect(await sync(stub)).toMatchObject({ ok: true });
  });

  it("redacts arbitrary schema strings", async () => {
    const { stub, history } = await fixture();
    history.pages[1]!.schema = "private-string" as unknown as number;
    await sync(stub);
    const status = await diagnostics(stub);
    expect(status).toMatchObject({ lastSync: { diagnostics: { compatibilityIssue: {
      endpoint: "page", problem: "schema", schema: "invalid",
    } } } });
    expect(JSON.stringify(status)).not.toContain("private-string");
  });

  it("blocks an advertised new schema before folding or sending a POST, even after a later clean sync", async () => {
    const { stub, cloud, history, append } = await fixture();
    append({ third: { t: 0, e: "Task6", p: { tt: "Third" } } }, 2);
    expect(await write(stub, create("schema-changed"))).toMatchObject(blocked);
    expect(await diagnostics(stub)).toMatchObject({
      lastSync: { diagnostics: { compatibilityIssue: { endpoint: "page", problem: "schema", schema: 2 } } },
      cursor: { serverIndex: 1 },
      writeCompatibility: { blocked: true, reason: "unsupported_history_schema" },
    });
    history.pages[1]!.schema = 301;
    expect(await sync(stub)).toMatchObject({ ok: true, endIndex: 2 });
    expect(await write(stub, create("after-clean-sync"))).toMatchObject(blocked);
    expect(cloud.commits).toHaveLength(0);
  });

  it("rejects malformed entries before moving the cursor and never sends a POST", async () => {
    const { stub, cloud, append } = await fixture();
    append({ broken: { t: 0, e: "Task6", p: null } } as unknown as HistorySlot);
    expect(await write(stub, create("malformed"))).toMatchObject(blocked);
    expect(await diagnostics(stub)).toMatchObject({
      lastSync: { diagnostics: { compatibilityIssue: { endpoint: "page", problem: "entry", schema: 301 } } },
      cursor: { serverIndex: 1 },
      writeCompatibility: { blocked: true, reason: "unsupported_history_schema" },
    });
    expect(cloud.commits).toHaveLength(0);
  });

  it("checks terminal pages too (a fresh head alone does not establish compatibility)", async () => {
    const { stub, cloud, history } = await fixture();
    history.pages[1]!.schema = 99;
    expect(await write(stub, create("terminal-change"))).toMatchObject(blocked);
    expect(cloud.commits).toHaveLength(0);
  });

  it.each(["Task999", "FutureEntity", 99])("latches a newly encountered unsupported entity %s before single or batch writes", async entity => {
    const { stub, cloud, append } = await fixture();
    append({ future: { t: 0, e: entity, p: { tt: "Unsupported" } } });
    expect(await write(stub, create("new-kind"))).toMatchObject(blocked);
    expect(await diagnostics(stub)).toMatchObject({
      cursor: { serverIndex: 2, lag: 0 },
      freshness: { fresh: false },
      writeCompatibility: { blocked: true, reason: "unsupported_history_entity" },
    });
    expect(await sync(stub)).toMatchObject({ ok: true, itemsProcessed: 0 });
    // The historical event log can be pruned; the write block is independent.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("DELETE FROM sync_events");
    });
    expect(await write(stub, {
      name: "batch_complete", arguments: { commandId: "batch-after-change", taskIds: ["first", "second"] }, safety: {},
    })).toMatchObject(blocked);
    expect(await write(stub, create("dry-run"), true)).toMatchObject({ status: "dry_run", committed: false });
    expect(cloud.commits).toHaveLength(0);
  });

  it("rejects unknown history operation values rather than treating them as updates", async () => {
    const { stub, cloud, append } = await fixture();
    append({ first: { t: 99, e: "Task6", p: { tt: "Not an understood update" } } });
    expect(await write(stub, create("new-operation"))).toMatchObject(blocked);
    expect(await diagnostics(stub)).toMatchObject({
      writeCompatibility: { blocked: true, reason: "unsupported_history_operation" },
    });
    expect(cloud.commits).toHaveLength(0);
  });

  it("also blocks a schema change announced by the final live-write metadata check", async () => {
    const { stub, history, cloud } = await fixture();
    history.meta.schema = 301;
    const result = await runInDurableObject(stub, (_instance, state) =>
      runLiveWriteTool(state.storage.sql, create("meta-changed"), liveEnv));
    expect(result).toMatchObject(blocked);
    delete history.meta.schema;
    expect(await write(stub, create("meta-reverted"))).toMatchObject(blocked);
    expect(cloud.commits).toHaveLength(0);
  });

  it("does not mistake old warning logs or supported preference types for a new schema change", async () => {
    const { stub, cloud, append } = await fixture();
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO sync_events (run_id, level, code, message) SELECT id, 'warn', 'unknown_item_kind', 'Historical warning' FROM sync_runs LIMIT 1");
    });
    append({ prefs: { t: 1, e: "Settings5", p: {} } });
    expect(await write(stub, create("known-schema"))).toMatchObject({ committed: true, status: "verified" });
    expect(await diagnostics(stub)).toMatchObject({
      writeCompatibility: { blocked: false, reason: null },
    });
    expect(cloud.commits).toHaveLength(1);
  });
});
