import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("bounded task lookup index migration", () => {
  it("migrates an existing mirror without changing task, note, cursor or write audit rows", async () => {
    const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(`query-index-${crypto.randomUUID()}`));
    await stub.fetch("https://account.local/status");
    await runInDurableObject(stub, (instance, ctx) => {
      const sql = ctx.storage.sql;
      const indexes = ["idx_tasks_project_container", "idx_tasks_heading_container", "idx_tasks_area_container",
        "idx_tasks_deadlines", "idx_tags_parent", "idx_task_tags_tag_task", "idx_tasks_repeating", "idx_tasks_search_order",
        "idx_tasks_active_recurrence_parent", "idx_tasks_active_recurrence_unusual"];
      for (const name of indexes) sql.exec(`DROP INDEX ${name}`);
      sql.exec("UPDATE schema_meta SET value='8' WHERE key='version'");
      sql.exec(`INSERT INTO tasks(id,title,tp,ss,tr,project_id,notes_text,payload_json,updated_at)
        VALUES ('owned-task','Synthetic task',0,0,0,'project','Preserve café 🙂','{}','2020-01-01')`);
      sql.exec("INSERT INTO sync_state(key,value) VALUES('server_index','123')");
      const before = sql.exec("SELECT * FROM tasks").toArray();
      const cursor = sql.exec("SELECT * FROM sync_state ORDER BY key").toArray();
      const audit = sql.exec("SELECT * FROM operation_log").toArray();
      (instance as unknown as { ensureSchema(): void }).ensureSchema();
      expect(sql.exec("SELECT * FROM tasks").toArray()).toEqual(before);
      expect(sql.exec("SELECT * FROM sync_state ORDER BY key").toArray()).toEqual(cursor);
      expect(sql.exec("SELECT * FROM operation_log").toArray()).toEqual(audit);
      expect(sql.exec("SELECT value FROM schema_meta WHERE key='version'").toArray()[0]?.value).toBe("9");
      const names = sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='index'").toArray().map(row => row.name);
      expect(names).toEqual(expect.arrayContaining(indexes));
      (instance as unknown as { ensureSchema(): void }).ensureSchema();
      expect(sql.exec("SELECT * FROM tasks").toArray()).toEqual(before);
    });
  });
});
