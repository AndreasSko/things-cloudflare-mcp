import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { handleMcp } from "../src/mcp";

const headers = { authorization: "Bearer test-token", "content-type": "application/json" };

function request(body: unknown, extraHeaders: Record<string, string> = {}): Request {
  return new Request("https://worker.local/mcp", {
    method: "POST",
    headers: { ...headers, ...extraHeaders },
    body: JSON.stringify(body),
  });
}

describe("MCP protocol negotiation and liveness", () => {
  it.each(["2025-03-26", "2025-06-18", "2025-11-25"])("negotiates the client's supported version %s", async (version) => {
    const response = await handleMcp(request({
      jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: version },
    }), env);

    expect(response.headers.get("mcp-protocol-version")).toBe(version);
    await expect(response.json()).resolves.toMatchObject({
      jsonrpc: "2.0", id: 1, result: { protocolVersion: version },
    });
  });

  it("offers the latest supported version when the requested version is unsupported", async () => {
    const response = await handleMcp(request({
      jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2099-01-01" },
    }), env);

    expect(response.headers.get("mcp-protocol-version")).toBe("2025-11-25");
    await expect(response.json()).resolves.toMatchObject({ result: { protocolVersion: "2025-11-25" } });
  });

  it("answers authenticated session pings with an empty result in the negotiated version", async () => {
    const initialized = await handleMcp(request({
      jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" },
    }), env);
    const sessionId = initialized.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();
    const response = await handleMcp(request({ jsonrpc: "2.0", id: "ping-1", method: "ping" }, {
      "mcp-session-id": sessionId ?? "",
      "mcp-protocol-version": "2025-03-26",
    }), env);

    expect(response.headers.get("mcp-protocol-version")).toBe("2025-03-26");
    await expect(response.json()).resolves.toEqual({ jsonrpc: "2.0", id: "ping-1", result: {} });
  });

  it("still requires a valid session for ping", async () => {
    const response = await handleMcp(request({ jsonrpc: "2.0", id: 1, method: "ping" }), env);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "invalid_mcp_session" });
  });
});
