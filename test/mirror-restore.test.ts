import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { applyMirrorSnapshotDiff, mirrorSnapshotFingerprint, validateMirrorSnapshot, validateOperatorHeadCheck, type MirrorSnapshot } from "../src/sync/restore";

function task(id: string, patch: Record<string, string | number | null> = {}) {
  return { id, title: "Synthetic task", st: 1, sr: null, tir: null, ti: 0, sb: 0, ss: "0", tp: 0, deadline: null,
    area_id: null, project_id: null, heading_id: null, tr: 0, ix: "1", payload_json: '{"tt":"Synthetic task"}',
    deleted_at: null, deleted_by_history_index: null, updated_at: "2026-01-01 00:00:00", sr_iso: null, tir_iso: null,
    notes_text: "Retained text", ...patch };
}

function snapshot(tasks: ReturnType<typeof task>[] = []): MirrorSnapshot {
  return { historyKeyId: "synthetic-history", serverIndex: 10, capturedAt: "2026-10-02T00:00:00.000Z",
    tables: { tasks, areas: [], tags: [], checklist_items: [], task_tags: [] } };
}

function initialize(ctx: DurableObjectState) {
  ctx.storage.sql.exec("INSERT INTO sync_state (key,value) VALUES ('history_key_id','synthetic-history'),('server_index','10')");
  ctx.storage.sql.exec("INSERT INTO history_keys (id,latest_index,selected) VALUES ('synthetic-history',10,1)");
}

async function withObject<T>(name: string, run: (ctx: DurableObjectState) => Promise<T>) {
  const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(`mirror-restore-${name}`));
  return runInDurableObject(stub, async (_instance, ctx) => run(ctx));
}

describe("atomic operator mirror restore", () => {
  it("accepts only a recent operator head check for the exact pinned history and snapshot", () => {
    const desired = snapshot(); const now = 1_790_919_000_000; const hash = "a".repeat(64);
    const proof = { snapshotSha256: hash, historyKeyId: desired.historyKeyId, serverIndex: desired.serverIndex, checkedAt: now - 1000 };
    expect(validateOperatorHeadCheck(JSON.stringify(proof), desired, hash, now)).toBe(true);
    for (const patch of [{ snapshotSha256: "b".repeat(64) }, { historyKeyId: "other" }, { serverIndex: 11 },
      { checkedAt: now - 120001 }, { checkedAt: now + 1 }, { checkedAt: "recent" }, { extra: true }]) {
      expect(validateOperatorHeadCheck(JSON.stringify({ ...proof, ...patch }), desired, hash, now)).toBe(false);
    }
    expect(validateOperatorHeadCheck("invalid JSON", desired, hash, now)).toBe(false);
  });
  it("pins the validated snapshot consistently regardless of row or property ordering", async () => {
    const first = snapshot([task("z"), task("a")]);
    const second = snapshot([Object.fromEntries(Object.entries(task("a")).reverse()) as ReturnType<typeof task>, task("z")]);
    expect(await mirrorSnapshotFingerprint(first)).toBe(await mirrorSnapshotFingerprint(second));
    expect(await mirrorSnapshotFingerprint(first)).not.toBe(await mirrorSnapshotFingerprint(snapshot([task("z", { notes_text: "Other text" }), task("a")])));
    await expect(mirrorSnapshotFingerprint({ ...first, operation_log: [] })).rejects.toMatchObject({ code: "invalid_snapshot" });
  });
  it("rechecks the operator approval at transaction entry and commits the head receipt atomically", async () => {
    await withObject("head-receipt", async ctx => {
      initialize(ctx);
      await expect(applyMirrorSnapshotDiff(ctx, snapshot([task("new")]), {
        headVerification: { mode: "operator", checkedAt: Date.now() - 120001 },
      })).rejects.toMatchObject({ code: "head_check_expired" });
      expect(ctx.storage.sql.exec("SELECT id FROM tasks").toArray()).toEqual([]);
      const headVerification = { mode: "operator" as const, checkedAt: Date.now() };
      await applyMirrorSnapshotDiff(ctx, snapshot([task("new")]), { headVerification });
      const audit = ctx.storage.sql.exec<{ value: string }>("SELECT value FROM sync_state WHERE key='last_mirror_restore'").toArray()[0];
      expect(JSON.parse(audit!.value)).toMatchObject({ headVerification });
    });
  });
  it("removes obsolete aliases and repairs notes without touching raw history, cursors, or provenance", async () => {
    await withObject("diff", async ctx => {
      initialize(ctx);
      ctx.storage.sql.exec("INSERT INTO tasks (id,title,payload_json,notes_text,updated_at) VALUES ('legacy-alias','Old alias','{}',NULL,'2026-01-01 00:00:00'),('canonical','Synthetic task','{\"tt\":\"Synthetic task\"}',NULL,'2026-01-01 00:00:00')");
      ctx.storage.sql.exec("INSERT INTO raw_history_items (history_key_id,history_index,slot_id,payload_json) VALUES ('synthetic-history',9,'synthetic-history:9','{}')");
      ctx.storage.sql.exec("INSERT INTO operation_log (id,tool_name,mode,status,ancestor_server_index,operation_count,redacted_argument_keys_json,conflict_retry_json,post_write_resync_json) VALUES ('preserve-op','create_task','live','committed',9,1,'[]','{}','{}')");
      ctx.storage.sql.exec("INSERT INTO sync_runs (id,trigger,status,start_index,end_index,items_processed) VALUES ('preserve-run','manual','success',9,10,1)");
      ctx.storage.sql.exec("INSERT INTO sync_events (run_id,level,code,message) VALUES ('preserve-run','info','preserve-event','Synthetic diagnostic')");
      ctx.storage.sql.exec("INSERT INTO sync_state (key,value) VALUES ('mirror_integrity_error','repair_required')");
      const result = await applyMirrorSnapshotDiff(ctx, snapshot([task("canonical"), task("new-canonical")]));
      expect(result.tables.tasks).toEqual({ inserted: 1, updated: 1, deleted: 1, unchanged: 0 });
      expect(result.rowsWritten).toBeGreaterThan(0);
      expect(result.rowsWritten).toBeLessThan(40_000);
      expect(result.snapshotSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(ctx.storage.sql.exec("SELECT id,notes_text FROM tasks ORDER BY id").toArray()).toEqual([
        { id: "canonical", notes_text: "Retained text" }, { id: "new-canonical", notes_text: "Retained text" },
      ]);
      for (const table of ["raw_history_items", "operation_log", "sync_runs", "sync_events", "history_keys"]) {
        expect(ctx.storage.sql.exec<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`).toArray()[0]?.count).toBe(1);
      }
      expect(ctx.storage.sql.exec("SELECT value FROM sync_state WHERE key='server_index'").toArray()).toEqual([{ value: "10" }]);
      expect(ctx.storage.sql.exec("SELECT value FROM sync_state WHERE key='mirror_integrity_error'").toArray()).toEqual([]);
      const audit = ctx.storage.sql.exec<{ value: string }>("SELECT value FROM sync_state WHERE key='last_mirror_restore'").toArray()[0];
      expect(JSON.parse(audit!.value)).toMatchObject({ sha256: result.snapshotSha256, serverIndex: 10 });
    });
  });

  it("preserves unchanged timestamps and avoids unnecessary indexed deletion marker writes", async () => {
    await withObject("unchanged", async ctx => {
      initialize(ctx);
      const original = snapshot([task("stable", { deleted_at: "2026-01-01 00:00:00", deleted_by_history_index: 3 })]);
      await applyMirrorSnapshotDiff(ctx, original);
      ctx.storage.sql.exec("UPDATE tasks SET updated_at='2026-01-02 00:00:00'");
      const copied = snapshot([task("stable", { deleted_at: "2026-10-02 00:00:00", deleted_by_history_index: 3, updated_at: "2026-10-02 00:00:00" })]);
      const result = await applyMirrorSnapshotDiff(ctx, copied);
      expect(result.tables.tasks).toEqual({ inserted: 0, updated: 0, deleted: 0, unchanged: 1 });
      expect(result.rowsWritten).toBe(1); // Only the atomic repair audit is written.
      expect(ctx.storage.sql.exec("SELECT updated_at,deleted_at FROM tasks WHERE id='stable'").toArray()).toEqual([
        { updated_at: "2026-01-02 00:00:00", deleted_at: "2026-01-01 00:00:00" },
      ]);
    });
  });

  it("rolls back every derived table when actual SQLite row writes exceed the budget", async () => {
    await withObject("budget", async ctx => {
      initialize(ctx);
      ctx.storage.sql.exec("INSERT INTO tasks (id,title,payload_json) VALUES ('old','Keep this row','{}')");
      ctx.storage.sql.exec("INSERT INTO sync_state (key,value) VALUES ('mirror_integrity_error','repair_required')");
      await expect(applyMirrorSnapshotDiff(ctx, snapshot([task("new")]), { maxRowsWritten: 0 })).rejects.toMatchObject({ code: "write_budget_exceeded" });
      expect(ctx.storage.sql.exec("SELECT id,title FROM tasks").toArray()).toEqual([{ id: "old", title: "Keep this row" }]);
      expect(ctx.storage.sql.exec("SELECT value FROM sync_state WHERE key='mirror_integrity_error'").toArray()).toEqual([{ value: "repair_required" }]);
      expect(ctx.storage.sql.exec("SELECT value FROM sync_state WHERE key='last_mirror_restore'").toArray()).toEqual([]);
    });
  });

  it("rolls back earlier table updates when a later table crosses the write budget", async () => {
    await withObject("multi-table-budget", async ctx => {
      initialize(ctx);
      await applyMirrorSnapshotDiff(ctx, snapshot([task("stable")]));
      ctx.storage.sql.exec("INSERT INTO areas(id,title,payload_json) VALUES ('area','Original area','{}')");
      const desired = snapshot([task("stable", { notes_text: "Changed note" })]);
      desired.tables.areas = [{ id: "area", title: "Changed area", payload_json: "{}", deleted_at: null, deleted_by_history_index: null, updated_at: "2026-10-02 00:00:00" }];
      desired.tables.tags = [{ id: "new-tag", title: "Synthetic tag", shortcut: null, parent_tag_id: null, payload_json: "{}", deleted_at: null, deleted_by_history_index: null, updated_at: "2026-10-02 00:00:00" }];
      await expect(applyMirrorSnapshotDiff(ctx, desired, { maxRowsWritten: 2 })).rejects.toMatchObject({ code: "write_budget_exceeded" });
      expect(ctx.storage.sql.exec("SELECT notes_text FROM tasks WHERE id='stable'").toArray()).toEqual([{ notes_text: "Retained text" }]);
      expect(ctx.storage.sql.exec("SELECT title FROM areas WHERE id='area'").toArray()).toEqual([{ title: "Original area" }]);
      expect(ctx.storage.sql.exec("SELECT id FROM tags").toArray()).toEqual([]);
    });
  });

  it("rejects history changes, cursor rewinds, and snapshots ahead of the local cursor", async () => {
    await withObject("identity", async ctx => {
      initialize(ctx);
      for (const patch of [{ historyKeyId: "other-history" }, { serverIndex: 9 }, { serverIndex: 11 }]) {
        await expect(applyMirrorSnapshotDiff(ctx, { ...snapshot([task("new")]), ...patch })).rejects.toMatchObject({ code: "historyKeyId" in patch ? "history_mismatch" : "cursor_mismatch" });
      }
      expect(ctx.storage.sql.exec("SELECT id FROM tasks").toArray()).toEqual([]);
    });
  });

  it.each([
    ["Task999", 1, "unsupported_history_entity"],
    ["Task6", 99, "unsupported_history_operation"],
  ] as const)("blocks writes when restoring %s operation %i", async (e, t, reason) => {
    await withObject("tail-" + reason, async ctx => {
      initialize(ctx);
      await applyMirrorSnapshotDiff(ctx, { ...snapshot([task("new")]), serverIndex: 11,
        historyTail: { startIndex: 10, items: [{ new: { e, t, p: {} } }] } });
      expect(ctx.storage.sql.exec("SELECT value FROM sync_state WHERE key='write_compatibility_block'").toArray())
        .toEqual([{ value: reason }]);
    });
  });

  it("advances only over a pinned contiguous tail and preserves bounded raw history", async () => {
    await withObject("tail", async ctx => {
      initialize(ctx);
      ctx.storage.sql.exec("INSERT INTO sync_state(key,value) VALUES ('raw_history_retention','2'),('raw_history_count','999'),('mirror_integrity_error','repair_required')");
      ctx.storage.sql.exec("INSERT INTO raw_history_items(history_key_id,history_index,slot_id,payload_json) VALUES ('synthetic-history',9,'synthetic-history:9','{}')");
      const desired = { ...snapshot([task("new")]), serverIndex: 13,
        historyTail: { startIndex: 10, items: [{ new: { t: 0, e: "Task7", p: { tt: "Synthetic task" } } }, {},
          { new: { t: 1, e: "Task7", p: { nt: "wire data" } }, preference: { t: 1, e: "Settings5", p: {} } }] } };
      const originalHash = await mirrorSnapshotFingerprint(desired);
      expect(await mirrorSnapshotFingerprint({ ...desired, historyTail: { ...desired.historyTail, items: [...desired.historyTail.items].reverse() } })).not.toBe(originalHash);
      const result = await applyMirrorSnapshotDiff(ctx, desired);
      expect(result.serverIndex).toBe(13);
      expect(ctx.storage.sql.exec("SELECT history_index,slot_id FROM raw_history_items ORDER BY history_index").toArray()).toEqual([
        { history_index: 11, slot_id: "synthetic-history:11" }, { history_index: 12, slot_id: "synthetic-history:12" },
      ]);
      expect(ctx.storage.sql.exec("SELECT payload_json FROM raw_history_items ORDER BY history_index").toArray()).toEqual(
        desired.historyTail.items.slice(1).map(slot => ({ payload_json: JSON.stringify(slot) })));
      expect(ctx.storage.sql.exec("SELECT notes_text FROM tasks WHERE id='new'").toArray()).toEqual([{ notes_text: "Retained text" }]);
      expect(ctx.storage.sql.exec("SELECT value FROM sync_state WHERE key='raw_history_count'").toArray()).toEqual([{ value: "2" }]);
      expect(ctx.storage.sql.exec("SELECT value FROM sync_state WHERE key='server_index'").toArray()).toEqual([{ value: "13" }]);
      expect(ctx.storage.sql.exec("SELECT latest_index FROM history_keys").toArray()).toEqual([{ latest_index: 13 }]);
      const receipt = ctx.storage.sql.exec<{ value: string }>("SELECT value FROM sync_state WHERE key='last_mirror_restore'").toArray()[0];
      expect(JSON.parse(receipt!.value)).toMatchObject({ previousServerIndex: 10, serverIndex: 13, capturedSlots: 3, prunedSlots: 2 });
      await expect(applyMirrorSnapshotDiff(ctx, desired)).rejects.toMatchObject({ code: "cursor_mismatch" });
    });
  });

  it("rejects overlapping or malformed tails and rolls back tail writes with entity changes", async () => {
    await withObject("tail-rollback", async ctx => {
      initialize(ctx);
      const slot = { synthetic: { t: 1, e: "Task7", p: { tt: "Synthetic task" } } };
      const desired = { ...snapshot([task("new")]), serverIndex: 11, historyTail: { startIndex: 10, items: [slot] } };
      for (const tail of [{ startIndex: 9, items: [slot] }, { startIndex: 10, items: [] }, { startIndex: 10, items: [null] },
        { startIndex: 10, items: [{ synthetic: { t: 1, e: "Task7" } }] }, { startIndex: 10, items: [slot], extra: true }]) {
        await expect(applyMirrorSnapshotDiff(ctx, { ...desired, historyTail: tail })).rejects.toMatchObject({ code: "invalid_snapshot" });
      }
      // Enough budget to insert the derived task, but insufficient for its raw
      // slot and metadata: every earlier mutation must roll back as well.
      await expect(applyMirrorSnapshotDiff(ctx, desired, { maxRowsWritten: 2 })).rejects.toMatchObject({ code: "write_budget_exceeded" });
      expect(ctx.storage.sql.exec("SELECT id FROM tasks").toArray()).toEqual([]);
      expect(ctx.storage.sql.exec("SELECT history_index FROM raw_history_items").toArray()).toEqual([]);
      expect(ctx.storage.sql.exec("SELECT value FROM sync_state WHERE key='server_index'").toArray()).toEqual([{ value: "10" }]);
      ctx.storage.sql.exec("INSERT INTO raw_history_items(history_key_id,history_index,slot_id,payload_json) VALUES ('synthetic-history',12,'synthetic-history:12','{}')");
      await expect(applyMirrorSnapshotDiff(ctx, desired)).rejects.toMatchObject({ code: "cursor_mismatch" });
      expect(ctx.storage.sql.exec("SELECT id FROM tasks").toArray()).toEqual([]);
    });
  });

  it("validates the entire snapshot before making any database mutation", async () => {
    await withObject("validation", async ctx => {
      initialize(ctx);
      const valid = snapshot([task("valid")]);
      const cases = [
        { ...valid, tables: { ...valid.tables, operation_log: [] } },
        { ...valid, tables: { ...valid.tables, tasks: [task("duplicate"), task("duplicate")] } },
        { ...valid, tables: { ...valid.tables, tasks: [task("bad", { payload_json: "[]" })] } },
        { ...valid, tables: { ...valid.tables, tasks: [task("bad", { notes_text: 123 })] } },
        { ...valid, tables: { ...valid.tables, tasks: [task("bad", { st: "invalid numeric status" })] } },
        { ...valid, tables: { ...valid.tables, tasks: [task("bad", { title: 123 })] } },
        { ...valid, tables: { ...valid.tables, tasks: [{ ...task("bad"), extra_column: "untrusted" }] } },
        { ...valid, tables: { ...valid.tables, tasks: [{ id: "partial", payload_json: "{}" }] } },
        { ...valid, tables: { ...valid.tables, task_tags: [{ task_id: "task", tag_id: "tag" }, { task_id: "task", tag_id: "tag" }] } },
      ];
      for (const value of cases) await expect(applyMirrorSnapshotDiff(ctx, value)).rejects.toMatchObject({ code: "invalid_snapshot" });
      expect(ctx.storage.sql.exec("SELECT id FROM tasks").toArray()).toEqual([]);
      expect(validateMirrorSnapshot(valid)).toMatchObject({ historyKeyId: "synthetic-history", serverIndex: 10 });
    });
  });
});
