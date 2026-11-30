import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { handleMcp } from "../src/mcp";
import { ADVANCED_WRITE_TOOL_NAMES } from "../src/tools/advanced-write";
import type { WorkerEnv } from "../src/env";

const newWrites = ["rename_task", "set_task_deadline", "set_task_tags", "move_task", "reopen_task", "trash_task", ...ADVANCED_WRITE_TOOL_NAMES];

async function rpc(testEnv: WorkerEnv, method: string, params = {}, session?: string) {
  return handleMcp(new Request("https://worker.local/mcp", {
    method: "POST", headers: {
      authorization: "Bearer test-token", "content-type": "application/json",
      ...(session ? { "mcp-session-id": session } : {}),
    }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }), testEnv);
}

describe("task editing catalog and lookup arguments", () => {
  it("lists all write tools when writes are enabled", async () => {
    const fetch = vi.fn();
    const account = { idFromName: () => "test", get: () => ({ fetch }) } as unknown as WorkerEnv["ACCOUNT"];
    const testEnv = { ...env, ACCOUNT: account, ENABLE_WRITE_TOOLS: "true" };
    const initialized = await rpc(testEnv, "initialize");
    const session = initialized.headers.get("mcp-session-id")!;
    const listed = await rpc(testEnv, "tools/list", {}, session);
    const body = await listed.json() as { result: { tools: Array<{ name: string }> } };
    const listedNames = body.result.tools.map((tool) => tool.name);
    for (const name of newWrites) expect(listedNames).toContain(name);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["get_task", {}], ["get_task", { taskId: "" }],
    ["get_task", { taskId: "owned-task", unexpected: true }],
    ["get_areas", { taskId: "owned-task" }], ["get_tags", { query: "anything" }],
    ["search_tasks", { query: "task", completionStatus: ["completed"] }],
    ["search_tasks", { query: "task", completionStatus: "trashed" }],
    ["search_tasks", { limit: 51 }], ["search_tasks", { limit: 1.5 }],
    ["search_tasks", { deadlineFrom: "2026-02-30" }],
    ["search_tasks", { deadlineFrom: "2026-10-03", deadlineTo: "2026-10-02" }],
    ["search_tasks", { tagIds: ["tag", "tag"] }],
    ["search_tasks", { cursor: "" }], ["search_tasks", { projectId: "  " }],
    ["get_project", {}], ["get_project", { projectId: "project", limit: 0 }],
    ["get_repeating", { unexpected: true }],
  ])("rejects invalid %s arguments before the mirror is called", async (name, args) => {
    const fetch = vi.fn();
    const account = { idFromName: () => "test", get: () => ({ fetch }) } as unknown as WorkerEnv["ACCOUNT"];
    const testEnv = { ...env, ACCOUNT: account };
    const initialized = await rpc(testEnv, "initialize");
    const result = await rpc(testEnv, "tools/call", { name, arguments: args },
      initialized.headers.get("mcp-session-id")!);
    expect(await result.text()).toContain("invalid_tool_arguments");
    expect(fetch).not.toHaveBeenCalled();
  });
});
