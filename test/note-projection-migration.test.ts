import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { crc32Utf8 } from "../src/things/notes";

const base = "Synthetic café";
const final = base + "\nVerified 🔒 suffix";
const full = () => ({ _t: "tx", t: 1, v: base, ch: crc32Utf8(base), ps: [
  { p: new TextEncoder().encode(base).length, l: 0, r: "\nVerified 🔒 suffix", ch: crc32Utf8(final) },
] });

function insert(sql: SqlStorage, id: string, nt: unknown, notes: string | null, deleted = false): void {
  sql.exec(`INSERT INTO tasks (id, title, ss, payload_json, notes_text, deleted_at, updated_at)
    VALUES (?, 'Synthetic task', 3, ?, ?, ?, '2025-01-01 00:00:00')`,
  id, JSON.stringify({ nt, md: 123, other: "preserved" }), notes, deleted ? "2025-02-01 00:00:00" : null);
}

async function withDatabase(name: string, callback: (instance: { ensureSchema(): void }, sql: SqlStorage) => void): Promise<void> {
  const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName("note-migration-" + name));
  await stub.fetch("https://account.local/status");
  await runInDurableObject(stub, (instance, ctx) => {
    ctx.storage.sql.exec("UPDATE schema_meta SET value = '7' WHERE key = 'version'");
    callback(instance as unknown as { ensureSchema(): void }, ctx.storage.sql);
  });
}

describe("cached full-note patch migration", () => {
  it("corrects only note text and preserves deleted rows, payloads, timestamps and cursor", async () => {
    await withDatabase("preserve", (instance, sql) => {
      insert(sql, "affected", full(), base, true);
      insert(sql, "already-correct", full(), final);
      insert(sql, "delta", { _t: "tx", t: 2, ps: [{ p: 0, l: 0, r: "x", ch: 1 }] }, "Later delta result");
      sql.exec("INSERT INTO sync_state (key,value) VALUES ('server_index','42')");
      const before = sql.exec("SELECT * FROM tasks ORDER BY id").toArray();
      const cursor = sql.exec("SELECT * FROM sync_state").toArray();
      instance.ensureSchema();
      const after = sql.exec("SELECT * FROM tasks ORDER BY id").toArray();
      expect(after).toEqual(before.map(row => row.id === "affected" ? { ...row, notes_text: final } : row));
      expect(sql.exec("SELECT * FROM sync_state").toArray()).toEqual(cursor);
      expect(sql.exec("SELECT value FROM schema_meta WHERE key='version'").toArray()[0]?.value).toBe("9");
      instance.ensureSchema();
      expect(sql.exec("SELECT * FROM tasks ORDER BY id").toArray()).toEqual(after);
    });
  });

  it("does not overwrite an unexpected cached value or finish the schema upgrade", async () => {
    await withDatabase("unexpected", (instance, sql) => {
      insert(sql, "a-valid", full(), base);
      insert(sql, "b-unexpected", full(), "Unexpected text");
      const before = sql.exec("SELECT * FROM tasks ORDER BY id").toArray();
      expect(() => instance.ensureSchema()).toThrow("note_repair_base_mismatch");
      expect(sql.exec("SELECT * FROM tasks ORDER BY id").toArray()).toEqual(before);
      expect(sql.exec("SELECT value FROM schema_meta WHERE key='version'").toArray()[0]?.value).toBe("7");
    });
  });

  it("rejects bad included patches before updating any candidate", async () => {
    await withDatabase("invalid", (instance, sql) => {
      insert(sql, "a-valid", full(), base);
      const invalid = full(); invalid.ps[0]!.ch = (invalid.ps[0]!.ch ^ 1) >>> 0;
      insert(sql, "b-invalid", invalid, base);
      const before = sql.exec("SELECT * FROM tasks ORDER BY id").toArray();
      expect(() => instance.ensureSchema()).toThrow("note_repair_checksum_mismatch");
      expect(sql.exec("SELECT * FROM tasks ORDER BY id").toArray()).toEqual(before);
    });
  });

  it("preserves the rebuild gate for older mirrors with no decoded base", async () => {
    await withDatabase("legacy", (instance, sql) => {
      sql.exec("UPDATE schema_meta SET value='6' WHERE key='version'");
      insert(sql, "legacy", full(), null);
      instance.ensureSchema();
      expect(sql.exec("SELECT notes_text FROM tasks WHERE id='legacy'").toArray()[0]?.notes_text).toBeNull();
      expect(sql.exec("SELECT value FROM sync_state WHERE key='mirror_integrity_error'").toArray()[0]?.value).toBe("mirror_rebuild_required");
      expect(sql.exec("SELECT value FROM schema_meta WHERE key='version'").toArray()[0]?.value).toBe("9");
    });
  });

  it("caps repair candidate count and total wire bytes without changing rows", async () => {
    await withDatabase("count-cap", (instance, sql) => {
      for (let i = 0; i < 101; i++) insert(sql, "candidate-" + i, full(), base);
      expect(() => instance.ensureSchema()).toThrow("note_repair_candidate_limit");
      expect(sql.exec("SELECT COUNT(*) AS n FROM tasks WHERE notes_text=?", base).toArray()[0]?.n).toBe(101);
    });
    await withDatabase("byte-cap", (instance, sql) => {
      const huge = { _t: "tx", t: 1, v: "x".repeat(256 * 1024), ps: [] };
      for (let i = 0; i < 5; i++) insert(sql, "too-large-" + i, huge, huge.v);
      expect(() => instance.ensureSchema()).toThrow("note_repair_byte_limit");
      expect(sql.exec("SELECT value FROM schema_meta WHERE key='version'").toArray()[0]?.value).toBe("7");
    });
  });
});
