import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleMcp } from "../src/mcp";
import { oauthProvider } from "../src/oauth";
import type { WorkerEnv } from "../src/env";

const resource = "https://worker.local/mcp";
const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "oauth-test", version: "1" },
  },
};

describe("OAuth discovery and access boundary", () => {
  it("publishes resource and authorization server metadata", async () => {
    const protectedResource = await SELF.fetch(
      "https://worker.local/.well-known/oauth-protected-resource/mcp",
    );
    expect(protectedResource.status).toBe(200);
    await expect(protectedResource.json()).resolves.toMatchObject({
      resource,
      authorization_servers: ["https://worker.local"],
      scopes_supported: ["mcp:read"],
    });

    const authorizationServer = await SELF.fetch(
      "https://worker.local/.well-known/oauth-authorization-server",
    );
    expect(authorizationServer.status).toBe(200);
    await expect(authorizationServer.json()).resolves.toMatchObject({
      issuer: "https://worker.local",
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
    });
  });

  it("keeps the existing bearer-token connection working", async () => {
    const response = await SELF.fetch(resource, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify(initialize),
    });
    expect(response.status).toBe(200);
  });

  it("exposes only read tools to authenticated OAuth requests", async () => {
    const headers = { "content-type": "application/json" };
    const initialized = await handleMcp(
      new Request(resource, { method: "POST", headers, body: JSON.stringify(initialize) }),
      env,
      "oauth",
    );
    expect(initialized.status).toBe(200);
    const session = initialized.headers.get("mcp-session-id");
    expect(session).toBeTruthy();

    const listed = await handleMcp(
      new Request(resource, {
        method: "POST",
        headers: { ...headers, "mcp-session-id": session! },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      }),
      env,
      "oauth",
    );
    const result = await listed.json() as {
      result: { tools: Array<{ name: string; securitySchemes: unknown[] }> };
    };
    expect(result.result.tools).toHaveLength(15);
    expect(result.result.tools.every((tool) => tool.securitySchemes.length === 1)).toBe(true);
    expect(result.result.tools.some((tool) => tool.name === "complete_task")).toBe(false);

    const writeAttempt = await handleMcp(
      new Request(resource, {
        method: "POST",
        headers: { ...headers, "mcp-session-id": session! },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 3, method: "tools/call",
          params: { name: "complete_task", arguments: { id: "anything" } },
        }),
      }),
      env,
      "oauth",
    );
    expect(await writeAttempt.text()).toContain("write_not_enabled");
  });
});

interface KvEntry {
  value: string;
  expiration?: number;
  metadata?: unknown;
}

// Only the KV operations the actual provider uses are emulated. TTL expiration
// follows the same clock as provider code, allowing expiry tests without waits.
class FakeOAuthKv {
  readonly entries = new Map<string, KvEntry>();
  readonly writes: Array<{ key: string; expiration?: number }> = [];
  readonly deletes: string[] = [];

  async get(key: string, options?: string | { type?: string }): Promise<unknown> {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiration !== undefined && entry.expiration <= Date.now() / 1000) {
      this.entries.delete(key);
      return null;
    }
    const type = typeof options === "string" ? options : options?.type;
    return type === "json" ? JSON.parse(entry.value) : entry.value;
  }

  async put(key: string, value: string, options?: {
    expiration?: number; expirationTtl?: number; metadata?: unknown;
  }): Promise<void> {
    const expiration = options?.expiration ?? (options?.expirationTtl === undefined
      ? undefined
      : Math.floor(Date.now() / 1000) + options.expirationTtl);
    const entry: KvEntry = {
      value,
      ...(expiration === undefined ? {} : { expiration }),
      ...(options?.metadata === undefined ? {} : { metadata: options.metadata }),
    };
    this.entries.set(key, entry);
    this.writes.push({ key, ...(expiration === undefined ? {} : { expiration }) });
  }

  async delete(key: string): Promise<void> {
    this.deletes.push(key);
    this.entries.delete(key);
  }

  async list(options?: { prefix?: string }): Promise<unknown> {
    const keys = [];
    for (const [name, entry] of this.entries) {
      if (!name.startsWith(options?.prefix ?? "") || await this.get(name) === null) continue;
      keys.push({ name, ...(entry.metadata === undefined ? {} : { metadata: entry.metadata }) });
    }
    return { keys, list_complete: true, cursor: "" };
  }
}

function cookieJar() {
  const values = new Map<string, string>();
  return {
    receive(response: Response) {
      for (const cookie of response.headers.getSetCookie()) {
        const pair = cookie.split(";")[0]!;
        const separator = pair.indexOf("=");
        const name = pair.slice(0, separator);
        if (/Max-Age=0(?:;|$)/i.test(cookie)) values.delete(name);
        else values.set(name, pair.slice(separator + 1));
      }
    },
    header: () => [...values].map(([name, value]) => `${name}=${value}`).join("; "),
  };
}

async function pkceChallenge(verifier: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(hash)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

let clientSequence = 0;

function fullOAuthFixture(githubId = 1000001, overrides: Partial<WorkerEnv> = {}, client: { clientId?: string; redirectUri?: string } = {}) {
  const kv = new FakeOAuthKv();
  const clientId = client.clientId ?? `https://chatgpt.com/oauth/things-test-${++clientSequence}`;
  const redirectUri = client.redirectUri ?? "https://chatgpt.com/connector/oauth/callback";
  const verifier = "test-client-verifier-with-enough-randomness-1234567890";
  const cookies = cookieJar();
  const testEnv: WorkerEnv = { ...env, ...overrides, OAUTH_KV: kv as unknown as KVNamespace };
  const provider = oauthProvider(testEnv);
  const outbound: Array<{ url: string; method: string; body: string; authorization: string | null }> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const headers = new Headers(init?.headers);
    const request = { url, method: init?.method ?? "GET", body: String(init?.body ?? ""),
      authorization: headers.get("authorization") };
    outbound.push(request);
    if (url === clientId) return Response.json({
      client_id: clientId,
      client_name: "ChatGPT fake client",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }, { headers: { "cache-control": "max-age=60" } });
    if (url === "https://github.com/login/oauth/access_token") {
      return Response.json({ access_token: "fake-github-access-token" });
    }
    if (url === "https://api.github.com/user") return Response.json({ id: githubId });
    throw new Error(`Unexpected outbound test request: ${url}`);
  });

  async function send(path: string | URL, init?: RequestInit): Promise<Response> {
    const context = createExecutionContext();
    const response = await provider.fetch(new Request(new URL(path, resource), init), testEnv, context);
    await waitOnExecutionContext(context);
    cookies.receive(response);
    return response;
  }

  async function consent(parameters: Record<string, string> = {}) {
    const url = new URL("/authorize", resource);
    url.search = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: "code",
      scope: "mcp:read", state: "original-client-state", resource,
      code_challenge: await pkceChallenge(verifier), code_challenge_method: "S256",
      ...parameters,
    }).toString();
    const response = await send(url);
    const html = await response.text();
    const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1];
    return { response, handle, html };
  }

  async function decision(handle: string, value = "approve", browserCookie = cookies.header()) {
    return send("/authorize", {
      method: "POST", headers: { cookie: browserCookie },
      body: new URLSearchParams({ handle, decision: value }),
    });
  }

  async function upstream(parameters: Record<string, string> = {}) {
    const page = await consent(parameters);
    expect(page.response.status).toBe(200);
    expect(page.handle).toBeTruthy();
    const approved = await decision(page.handle!);
    expect(approved.status).toBe(302);
    return new URL(approved.headers.get("location")!);
  }

  async function callback(githubUrl: URL, browserCookie = cookies.header()) {
    return send(`/oauth/callback?code=fake-github-code&state=${githubUrl.searchParams.get("state")}`, {
      headers: { cookie: browserCookie },
    });
  }

  async function authorizationCode(parameters: Record<string, string> = {}) {
    const githubUrl = await upstream(parameters);
    const response = await callback(githubUrl);
    expect(response.status).toBe(302);
    const redirect = new URL(response.headers.get("location")!);
    const code = redirect.searchParams.get("code");
    expect(code).toBeTruthy();
    return { code: code!, githubUrl, redirect };
  }

  async function exchange(code: string, parameters: Record<string, string> = {}) {
    return send("/oauth/token", {
      method: "POST", body: new URLSearchParams({
        grant_type: "authorization_code", client_id: clientId, code,
        redirect_uri: redirectUri, code_verifier: verifier, resource, ...parameters,
      }),
    });
  }

  async function token(parameters: Record<string, string> = {}) {
    const { code } = await authorizationCode(parameters);
    const response = await exchange(code);
    expect(response.status).toBe(200);
    return response.json() as Promise<{
      access_token: string; refresh_token: string; expires_in: number; scope: string;
    }>;
  }

  async function mcp(accessToken: string, body: unknown = initialize, session?: string) {
    return send(resource, {
      method: "POST", headers: {
        authorization: `Bearer ${accessToken}`, "content-type": "application/json",
        ...(session === undefined ? {} : { "mcp-session-id": session }),
      }, body: JSON.stringify(body),
    });
  }

  return { kv, provider, testEnv, clientId, verifier, cookies, outbound, send,
    consent, decision, upstream, callback, authorizationCode, exchange, token, mcp };
}

afterEach(() => vi.restoreAllMocks());

const generalWrites: Partial<WorkerEnv> = {
  ENABLE_WRITE_TOOLS: "true",
  WRITE_DRY_RUN: "false",
};

function fakeWriteAccount() {
  const calls: Array<Record<string, unknown>> = [];
  const account = {
    idFromName: () => "fake-account",
    get: () => ({ fetch: async (_url: string, init: RequestInit) => {
      calls.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return Response.json({ dryRun: false, verified: true, taskId: "test-created-task" });
    } }),
  } as unknown as WorkerEnv["ACCOUNT"];
  return { calls, account };
}

describe("OAuth consent for general task editing", () => {
  it("advertises write scope only when general writes are enabled", async () => {
    const fixture = fullOAuthFixture(1000001, generalWrites);
    const metadata = await fixture.send("/.well-known/oauth-protected-resource/mcp");
    await expect(metadata.json()).resolves.toMatchObject({ scopes_supported: ["mcp:read", "mcp:write"] });
    const server = await fixture.send("/.well-known/oauth-authorization-server");
    await expect(server.json()).resolves.toMatchObject({ scopes_supported: ["mcp:read", "mcp:write"] });
  });

  it("offers editing tools without secrets but challenges an existing read-only grant", async () => {
    const writes = fakeWriteAccount();
    const fixture = fullOAuthFixture(1000001, { ...generalWrites, ACCOUNT: writes.account });
    const tokens = await fixture.token();
    expect(tokens.scope).toBe("mcp:read");
    const initialized = await fixture.mcp(tokens.access_token);
    const session = initialized.headers.get("mcp-session-id")!;
    const listed = await fixture.mcp(tokens.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" }, session);
    const body = await listed.json() as { result: { tools: Array<{
      name: string; inputSchema: { properties: Record<string, unknown>; required: string[] };
      securitySchemes: unknown; annotations: { readOnlyHint?: boolean };
    }> } };
    expect(body.result.tools).toHaveLength(48);
    const create = body.result.tools.find((tool) => tool.name === "create_task")!;
    expect(create.securitySchemes).toEqual([{ type: "oauth2", scopes: ["mcp:read", "mcp:write"] }]);
    expect(create.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
    expect(create.inputSchema.properties).not.toHaveProperty("confirmationToken");
    expect(create.inputSchema.required).not.toContain("confirmationToken");
    expect(create.inputSchema.required).toContain("commandId");
    expect(body.result.tools.filter((tool) => tool.annotations.readOnlyHint === false)
      .every((tool) => tool.inputSchema.required.includes("commandId"))).toBe(true);
    const attempted = await fixture.mcp(tokens.access_token, {
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "create_task", arguments: { title: "Ordinary task", commandId: "command-1" } },
    }, session);
    await expect(attempted.json()).resolves.toMatchObject({ result: {
      isError: true,
      structuredContent: { error: { code: "insufficient_scope" } },
      _meta: { "mcp/www_authenticate": [
        'Bearer resource_metadata="https://worker.local/.well-known/oauth-protected-resource/mcp", error="insufficient_scope", scope="mcp:read mcp:write"',
      ] },
    } });
    expect(writes.calls).toEqual([]);
    expect(JSON.stringify(body)).not.toContain("server-only-confirmation-secret");
  });

  it("keeps commandId optional in OAuth dry-run schemas", async () => {
    const fixture = fullOAuthFixture(1000001, { ...generalWrites, WRITE_DRY_RUN: "true" });
    const tokens = await fixture.token();
    const initialized = await fixture.mcp(tokens.access_token);
    const listed = await fixture.mcp(tokens.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" },
      initialized.headers.get("mcp-session-id")!);
    const body = await listed.json() as { result: { tools: Array<{ name: string; inputSchema: { required?: string[] } }> } };
    const create = body.result.tools.find((tool) => tool.name === "create_task")!;
    expect(create.inputSchema.required).not.toContain("commandId");
    expect(create.inputSchema.required).not.toContain("confirmationToken");
  });

  it("issues explicitly consented write scope and strips the server secret before dispatch", async () => {
    const writes = fakeWriteAccount();
    const fixture = fullOAuthFixture(1000001, { ...generalWrites, ACCOUNT: writes.account });
    const page = await fixture.consent({ scope: "mcp:read mcp:write" });
    expect(page.html).toContain("read and edit Things");
    expect(page.html).toContain("replace task notes");
    expect(page.html).toContain("throughout your account");
    const tokens = await fixture.token({ scope: "mcp:read mcp:write" });
    expect(tokens.scope).toBe("mcp:read mcp:write");
    const initialized = await fixture.mcp(tokens.access_token);
    const session = initialized.headers.get("mcp-session-id")!;
    const result = await fixture.mcp(tokens.access_token, {
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "create_task", arguments: { title: "Ordinary task", commandId: "command-1" } },
    }, session);
    await expect(result.json()).resolves.toMatchObject({ result: { structuredContent: { verified: true } } });
    expect(writes.calls).toHaveLength(1);
    expect(writes.calls[0]!.arguments).toEqual({ title: "Ordinary task", commandId: "command-1" });
    expect(JSON.stringify(writes.calls)).not.toContain("server-only-confirmation-secret");
    const rejected = await fixture.mcp(tokens.access_token, {
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: { name: "create_task", arguments: { title: "Ordinary task", commandId: "command-2", confirmationToken: "client-supplied" } },
    }, session);
    expect(await rejected.text()).toContain("invalid_tool_arguments");
    expect(writes.calls).toHaveLength(1);
  });

  it.each([
    ["rename_task", { title: "New title" }],
    ["set_task_deadline", { deadline: null }],
    ["set_task_tags", { tagIds: [] }],
    ["move_task", { destination: "inbox" }],
    ["reopen_task", {}],
    ["trash_task", {}],
    ["update_task_notes", { notes: "\nMore", mode: "append" }],
    ["add_task_tags", { tagIds: ["tag-a"] }],
    ["remove_task_tags", { tagIds: ["tag-a"] }],
    ["add_checklist_item", { title: "One" }],
    ["rename_checklist_item", { checklistItemId: "item-a", title: "Two" }],
    ["set_checklist_item_completed", { checklistItemId: "item-a", completed: true }],
    ["remove_checklist_item", { checklistItemId: "item-a" }],
    ["set_task_reminder", { time: null }],
    ["restore_task", {}],
    ["cancel_task", {}],
  ])("requires approved write scope for %s and dispatches the exact arguments", async (name, fields) => {
    const writes = fakeWriteAccount();
    const fixture = fullOAuthFixture(1000001, { ...generalWrites, ACCOUNT: writes.account });
    const readToken = await fixture.token();
    const args = { taskId: "owned-task", ...fields, commandId: "new-edit-command" };
    const initializedRead = await fixture.mcp(readToken.access_token);
    const denied = await fixture.mcp(readToken.access_token, {
      jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args },
    }, initializedRead.headers.get("mcp-session-id")!);
    expect(await denied.text()).toContain("insufficient_scope");
    expect(writes.calls).toEqual([]);
    const writeToken = await fixture.token({ scope: "mcp:read mcp:write" });
    const initializedWrite = await fixture.mcp(writeToken.access_token);
    const accepted = await fixture.mcp(writeToken.access_token, {
      jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args },
    }, initializedWrite.headers.get("mcp-session-id")!);
    await expect(accepted.json()).resolves.toMatchObject({ result: { structuredContent: { verified: true } } });
    expect(writes.calls).toHaveLength(1);
    expect(writes.calls[0]!.name).toBe(name);
    expect(writes.calls[0]!.arguments).toEqual(args);
    expect(JSON.stringify(writes.calls)).not.toContain("server-only-confirmation-secret");
  });

  it.each([
    ["create_project", { title: "New project" }],
    ["update_project", { projectId: "owned-project", notes: "New notes" }],
    ["complete_project", { projectId: "owned-project" }],
    ["create_heading", { projectId: "owned-project", title: "Heading" }],
    ["rename_heading", { projectId: "owned-project", headingId: "heading-a", title: "New heading" }],
    ["create_repeating_task", { title: "Repeating", recurrence: { mode: "fixed", frequency: "weekly", interval: 1, startDate: "2026-10-02", weekdays: [5] } }],
    ["update_repeating_task", { templateId: "owned-template", recurrence: { mode: "after_completion", frequency: "daily", interval: 2, startDate: "2026-10-02" } }],
    ["pause_repeating_task", { templateId: "owned-template", paused: true }],
    ["complete_repeating_occurrence", { taskId: "owned-occurrence", templateId: "owned-template" }],
  ])("enforces write consent and exact dispatch for %s", async (name, fields) => {
    const writes = fakeWriteAccount();
    const fixture = fullOAuthFixture(1000001, { ...generalWrites, ACCOUNT: writes.account });
    const args = { ...fields, commandId: "advanced-command" };
    const readToken = await fixture.token();
    const readInit = await fixture.mcp(readToken.access_token);
    const denied = await fixture.mcp(readToken.access_token, {
      jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args },
    }, readInit.headers.get("mcp-session-id")!);
    expect(await denied.text()).toContain("insufficient_scope");
    expect(writes.calls).toEqual([]);
    const writeToken = await fixture.token({ scope: "mcp:read mcp:write" });
    const writeInit = await fixture.mcp(writeToken.access_token);
    const accepted = await fixture.mcp(writeToken.access_token, {
      jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args },
    }, writeInit.headers.get("mcp-session-id")!);
    await expect(accepted.json()).resolves.toMatchObject({ result: { structuredContent: { verified: true } } });
    expect(writes.calls).toHaveLength(1);
    expect(writes.calls[0]).toMatchObject({ name, arguments: args });
    expect(JSON.stringify(writes.calls)).not.toContain("server-only-confirmation-secret");
  });

  it("never upgrades a read-only refresh grant when general editing becomes available", async () => {
    const fixture = fullOAuthFixture(1000001, generalWrites);
    const tokens = await fixture.token();
    const refreshed = await fixture.send("/oauth/token", {
      method: "POST", body: new URLSearchParams({
        client_id: fixture.clientId, grant_type: "refresh_token", refresh_token: tokens.refresh_token, resource,
      }),
    });
    expect(refreshed.status).toBe(200);
    const fresh = await refreshed.json() as { access_token: string; scope: string };
    expect(fresh.scope).toBe("mcp:read");
    const initialized = await fixture.mcp(fresh.access_token);
    const rejected = await fixture.mcp(fresh.access_token, {
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "complete_task", arguments: { taskId: "existing-task", commandId: "command-1" } },
    }, initialized.headers.get("mcp-session-id")!);
    expect(await rejected.text()).toContain("insufficient_scope");
  });

  it("grants only read access when the authorization scope parameter is omitted", async () => {
    const writes = fakeWriteAccount();
    const fixture = fullOAuthFixture(1000001, { ...generalWrites, ACCOUNT: writes.account });
    const url = new URL("/authorize", resource);
    url.search = new URLSearchParams({
      client_id: fixture.clientId, redirect_uri: "https://chatgpt.com/connector/oauth/callback",
      response_type: "code", state: "omitted-scope-state", resource,
      code_challenge: await pkceChallenge(fixture.verifier), code_challenge_method: "S256",
    }).toString();
    expect(url.searchParams.has("scope")).toBe(false);
    const page = await fixture.send(url);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("This connection cannot edit tasks");
    expect(html).not.toContain("read and edit Things");
    const handle = /name="handle" value="([^"]+)"/.exec(html)![1]!;
    const approved = await fixture.decision(handle);
    const callback = await fixture.callback(new URL(approved.headers.get("location")!));
    const code = new URL(callback.headers.get("location")!).searchParams.get("code")!;
    const exchanged = await fixture.exchange(code);
    expect(exchanged.status).toBe(200);
    const issued = await exchanged.json() as { access_token: string; scope: string };
    expect(issued.scope).toBe("mcp:read");
    const initialized = await fixture.mcp(issued.access_token);
    const attempted = await fixture.mcp(issued.access_token, {
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "create_task", arguments: { title: "Ordinary task", commandId: "omitted-scope-write" } },
    }, initialized.headers.get("mcp-session-id")!);
    expect(await attempted.text()).toContain("insufficient_scope");
    expect(writes.calls).toEqual([]);
  });

  it("filters an explicit refresh scope expansion against the stored read-only grant", async () => {
    const writes = fakeWriteAccount();
    const fixture = fullOAuthFixture(1000001, { ...generalWrites, ACCOUNT: writes.account });
    const issued = await fixture.token();
    const refreshed = await fixture.send("/oauth/token", {
      method: "POST", body: new URLSearchParams({
        client_id: fixture.clientId, grant_type: "refresh_token", refresh_token: issued.refresh_token,
        resource, scope: "mcp:read mcp:write",
      }),
    });
    expect(refreshed.status).toBe(200);
    const fresh = await refreshed.json() as { access_token: string; scope: string };
    expect(fresh.scope).toBe("mcp:read");
    for (const accessToken of [issued.access_token, fresh.access_token]) {
      const initialized = await fixture.mcp(accessToken);
      expect(initialized.status).toBe(200);
      const attempted = await fixture.mcp(accessToken, {
        jsonrpc: "2.0", id: 2, method: "tools/call",
        params: { name: "complete_task", arguments: { taskId: "existing-task", commandId: "scope-expansion-write" } },
      }, initialized.headers.get("mcp-session-id")!);
      expect(await attempted.text()).toContain("insufficient_scope");
    }
    expect(writes.calls).toEqual([]);
  });

  it("rejects unknown scopes, unsupported write scope, and write-only requests before consent", async () => {
    const fixture = fullOAuthFixture(1000001, generalWrites);
    for (const scope of ["mcp:read arbitrary:permission", "mcp:write"]) {
      const denied = await fixture.consent({ scope });
      expect(denied.response.status).toBe(302);
      expect(new URL(denied.response.headers.get("location")!).searchParams.get("error")).toBe("invalid_scope");
    }
    expect(fixture.kv.writes).toEqual([]);
    const readonly = fullOAuthFixture();
    const denied = await readonly.consent({ scope: "mcp:read mcp:write" });
    expect(new URL(denied.response.headers.get("location")!).searchParams.get("error")).toBe("invalid_scope");
  });

  it("rechecks enabled scope at the callback and continues enforcing the owner identity", async () => {
    const fixture = fullOAuthFixture(1000001, generalWrites);
    const github = await fixture.upstream({ scope: "mcp:read mcp:write" });
    fixture.testEnv.ENABLE_WRITE_TOOLS = "false";
    const denied = await fixture.callback(github);
    expect(new URL(denied.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
    expect(fixture.outbound.every((request) => request.url === fixture.clientId)).toBe(true);
    const nonowner = fullOAuthFixture(999999, generalWrites);
    const deniedOwner = await nonowner.callback(await nonowner.upstream({ scope: "mcp:read mcp:write" }));
    expect(new URL(deniedOwner.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
    expect([...nonowner.kv.entries.keys()].some((key) => key.startsWith("grant:") || key.startsWith("token:"))).toBe(false);
  });
});

describe("complete OAuth provider flow with fake identity and KV", () => {
  it("rejects authorization bursts before metadata lookup or KV writes", async () => {
    const fixture = fullOAuthFixture();
    const limit = vi.fn(async () => ({ success: false }));
    fixture.testEnv.OAUTH_RATE_LIMITER = { limit };

    const consent = await fixture.consent();
    expect(consent.response.status).toBe(429);
    expect(consent.response.headers.get("retry-after")).toBe("60");
    const submitted = await fixture.decision("forged-handle");
    expect(submitted.status).toBe(429);
    expect(limit).toHaveBeenCalledTimes(2);
    expect(limit).toHaveBeenCalledWith({ key: "things-oauth-authorization" });
    expect(fixture.outbound).toEqual([]);
    expect(fixture.kv.writes).toEqual([]);
  });

  it("continues browser-bound authorization when the optional limiter allows it", async () => {
    const fixture = fullOAuthFixture();
    const limit = vi.fn(async () => ({ success: true }));
    fixture.testEnv.OAUTH_RATE_LIMITER = { limit };
    const issued = await fixture.token();
    expect((await fixture.mcp(issued.access_token)).status).toBe(200);
    expect(limit).toHaveBeenCalledTimes(2);
  });

  it("rejects unapproved client IDs before any metadata fetch or KV write", async () => {
    const fixture = fullOAuthFixture();
    const page = await fixture.consent({ client_id: "https://untrusted.example/oauth/client" });
    expect(page.response.status).toBe(403);
    expect(fixture.outbound).toEqual([]);
    expect(fixture.kv.writes).toEqual([]);
  });

  it("accepts a Claude connector by default and honors a restricted allowlist", async () => {
    const claude = { clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata", redirectUri: "https://claude.ai/api/mcp/auth_callback" };
    const allowed = fullOAuthFixture(1000001, {}, claude);
    const page = await allowed.consent({ client_id: claude.clientId, redirect_uri: claude.redirectUri });
    expect(page.response.status).toBe(200);
    expect(page.handle).toBeTruthy();
    expect(page.html).toContain("claude.ai");

    const restricted = fullOAuthFixture(1000001, { OAUTH_ALLOWED_CLIENT_HOSTS: "chatgpt.com" }, claude);
    const blocked = await restricted.consent({ client_id: claude.clientId, redirect_uri: claude.redirectUri });
    expect(blocked.response.status).toBe(403);
    expect(restricted.outbound).toEqual([]);
  });

  it("measures one anonymous consent KV write per allowed authorization GET", async () => {
    const fixture = fullOAuthFixture();
    const first = await fixture.consent();
    const second = await fixture.consent();
    expect(first.response.status).toBe(200);
    expect(second.response.status).toBe(200);
    expect(first.handle).not.toBe(second.handle);
    expect(fixture.kv.writes).toHaveLength(2);
    expect(fixture.kv.writes.every((write) => write.key.startsWith("transaction:"))).toBe(true);
    expect([...fixture.kv.entries.values()].every((entry) => !entry.value.includes(fixture.clientId))).toBe(true);
    expect(first.response.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
    expect(first.response.headers.get("cache-control")).toBe("no-store");
    expect(first.response.headers.getSetCookie()[0]).toContain("Secure");
    expect(first.response.headers.getSetCookie()[0]).toContain("HttpOnly");
  });

  it("requires the consent browser cookie and consumes approved handles once", async () => {
    const fixture = fullOAuthFixture();
    const { handle } = await fixture.consent();
    const unbound = await fixture.decision(handle!, "approve", "");
    expect(unbound.status).toBe(400);
    expect(fixture.kv.writes).toHaveLength(1);
    const approved = await fixture.decision(handle!);
    expect(approved.status).toBe(302);
    const replay = await fixture.decision(handle!);
    expect(replay.status).toBe(400);
    expect(fixture.kv.writes).toHaveLength(2);
  });

  it("denies consent without contacting GitHub or creating a grant", async () => {
    const fixture = fullOAuthFixture();
    const { handle } = await fixture.consent();
    const denied = await fixture.decision(handle!, "deny");
    const redirect = new URL(denied.headers.get("location")!);
    expect(redirect.searchParams.get("error")).toBe("access_denied");
    expect(redirect.searchParams.get("state")).toBe("original-client-state");
    expect(fixture.outbound.every((request) => request.url === fixture.clientId)).toBe(true);
    expect(fixture.kv.entries.size).toBe(0);
  });

  it("requires upstream state and its browser cookie before GitHub exchange", async () => {
    const fixture = fullOAuthFixture();
    const githubUrl = await fixture.upstream();
    expect((await fixture.callback(githubUrl, "")).status).toBe(400);
    const forged = new URL(githubUrl);
    forged.searchParams.set("state", "forged-state");
    expect((await fixture.callback(forged)).status).toBe(400);
    expect((await fixture.send("/oauth/callback?code=fake-code")).status).toBe(400);
    expect(fixture.outbound.every((request) => request.url === fixture.clientId)).toBe(true);
  });

  it("keeps callback GET-only and rejects an unauthorized numeric GitHub identity", async () => {
    const fixture = fullOAuthFixture(999999);
    const githubUrl = await fixture.upstream();
    expect((await fixture.send("/oauth/callback", { method: "POST" })).status).toBe(405);
    const rejected = await fixture.callback(githubUrl);
    const redirect = new URL(rejected.headers.get("location")!);
    expect(redirect.searchParams.get("error")).toBe("access_denied");
    expect(redirect.searchParams.get("state")).toBe("original-client-state");
    expect([...fixture.kv.entries.keys()].some((key) => key.startsWith("grant:") || key.startsWith("token:"))).toBe(false);
  });

  it("binds both PKCE legs and serves only read tools using a real issued OAuth token", async () => {
    const fixture = fullOAuthFixture();
    const authorized = await fixture.authorizationCode();
    expect(authorized.redirect.searchParams.get("state")).toBe("original-client-state");
    const githubRequest = fixture.outbound.find((request) => request.url.includes("access_token"))!;
    const githubForm = new URLSearchParams(githubRequest.body);
    expect(githubRequest.method).toBe("POST");
    expect(githubForm.get("code_verifier")).toBeTruthy();
    expect(authorized.githubUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorized.githubUrl.searchParams.get("code_challenge"))
      .toBe(await pkceChallenge(githubForm.get("code_verifier")!));
    expect(fixture.outbound.find((request) => request.url.endsWith("/user"))?.authorization)
      .toBe("Bearer fake-github-access-token");
    const exchanged = await fixture.exchange(authorized.code);
    expect(exchanged.status).toBe(200);
    const tokens = await exchanged.json() as { access_token: string; scope: string };
    expect(tokens.scope).toBe("mcp:read");
    const initialized = await fixture.mcp(tokens.access_token);
    expect(initialized.status).toBe(200);
    const session = initialized.headers.get("mcp-session-id")!;
    const listed = await fixture.mcp(tokens.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" }, session);
    const list = await listed.json() as { result: { tools: Array<{ name: string }> } };
    expect(list.result.tools).toHaveLength(15);
    expect(list.result.tools.some((tool) => tool.name === "complete_task")).toBe(false);
    const write = await fixture.mcp(tokens.access_token, {
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "complete_task", arguments: { id: "personal-task" } },
    }, session);
    expect(await write.text()).toContain("write_not_enabled");
    expect(fixture.kv.writes).toHaveLength(5);
  });

  it("rejects an incorrect client PKCE verifier without issuing an access token", async () => {
    const fixture = fullOAuthFixture();
    const { code } = await fixture.authorizationCode();
    const response = await fixture.exchange(code, { code_verifier: "wrong-verifier-1234567890123456789012345678901234567890" });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_grant" });
    expect([...fixture.kv.entries.keys()].some((key) => key.startsWith("token:"))).toBe(false);
  });

  it.each(["consent", "upstream", "code"])("expires %s transactions before token issuance", async (kind) => {
    const fixture = fullOAuthFixture();
    const page = kind === "consent" ? await fixture.consent() : undefined;
    const githubUrl = kind === "upstream" ? await fixture.upstream() : undefined;
    const code = kind === "code" ? (await fixture.authorizationCode()).code : undefined;
    const future = Date.now() + 601_000;
    vi.spyOn(Date, "now").mockReturnValue(future);
    const response = page ? await fixture.decision(page.handle!)
      : githubUrl ? await fixture.callback(githubUrl)
        : await fixture.exchange(code!);
    expect(response.status).toBe(400);
    expect([...fixture.kv.entries.keys()].some((key) => key.startsWith("token:"))).toBe(false);
  });

  it("rejects expired access tokens", async () => {
    const fixture = fullOAuthFixture();
    const tokens = await fixture.token();
    expect((await fixture.mcp(tokens.access_token)).status).toBe(200);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + (tokens.expires_in + 1) * 1000);
    expect((await fixture.mcp(tokens.access_token)).status).toBe(401);
  });

  it("refreshes an expired access token and preserves read-only scope", async () => {
    const fixture = fullOAuthFixture();
    const tokens = await fixture.token();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + (tokens.expires_in + 1) * 1000);
    const refreshed = await fixture.send("/oauth/token", {
      method: "POST", body: new URLSearchParams({
        client_id: fixture.clientId, grant_type: "refresh_token",
        refresh_token: tokens.refresh_token, resource,
      }),
    });
    expect(refreshed.status).toBe(200);
    const newTokens = await refreshed.json() as { access_token: string; refresh_token: string; scope: string };
    expect(newTokens.access_token).not.toBe(tokens.access_token);
    expect(newTokens.refresh_token).not.toBe(tokens.refresh_token);
    expect(newTokens.scope).toBe("mcp:read");
    expect((await fixture.mcp(newTokens.access_token)).status).toBe(200);
    expect((await fixture.mcp(tokens.access_token)).status).toBe(401);
  });

  it("revokes a refresh grant and refuses its existing access token", async () => {
    const fixture = fullOAuthFixture();
    const tokens = await fixture.token();
    const revoked = await fixture.send("/oauth/token", {
      method: "POST", body: new URLSearchParams({
        client_id: fixture.clientId, token: tokens.refresh_token, token_type_hint: "refresh_token",
      }),
    });
    expect(revoked.status).toBe(200);
    expect((await fixture.mcp(tokens.access_token)).status).toBe(401);
  });

  it("rejects another resource at authorization and token exchange", async () => {
    const fixture = fullOAuthFixture();
    const denied = await fixture.consent({ resource: "https://other.example/mcp" });
    expect(new URL(denied.response.headers.get("location")!).searchParams.get("error")).toBe("invalid_target");
    expect(fixture.kv.writes).toHaveLength(0);
    const { code } = await fixture.authorizationCode();
    const exchanged = await fixture.exchange(code, { resource: "https://other.example/mcp" });
    expect(exchanged.status).toBe(400);
    await expect(exchanged.json()).resolves.toMatchObject({ error: "invalid_target" });
  });

  it("rejects a valid issued token when presented at another resource origin", async () => {
    const fixture = fullOAuthFixture();
    const tokens = await fixture.token();
    const response = await fixture.send("https://other.example/mcp", {
      method: "POST", headers: {
        authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json",
      }, body: JSON.stringify(initialize),
    });
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_token" });
  });

  it("rechecks the configured GitHub allowlist for each authenticated MCP request", async () => {
    const fixture = fullOAuthFixture();
    const tokens = await fixture.token();
    fixture.testEnv.GITHUB_ALLOWED_USER_ID = "another-user";
    expect((await fixture.mcp(tokens.access_token)).status).toBe(403);
  });
});
