import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { getThingsConfigStatus } from "../src/env";
import {
  ThingsClientError,
  computeBackoffDelayMs,
  createThingsClient,
  isRetryableError,
  isTerminalError,
} from "../src/things/client";
import {
  FAKE_THINGS_BASE_URL,
  FAKE_THINGS_EMAIL,
  FAKE_THINGS_PASSWORD,
  createDefaultHistories,
  installFakeThingsCloud,
} from "./helpers/fake-things-cloud";

function createFakeClient(options: Parameters<typeof createThingsClient>[2] = {}) {
  return createThingsClient(FAKE_THINGS_EMAIL, FAKE_THINGS_PASSWORD, {
    baseUrl: FAKE_THINGS_BASE_URL,
    sleep: async () => undefined,
    ...options,
  });
}

describe("Things Cloud read client", () => {
  it("accepts configured Unicode passwords while rejecting invalid header controls", () => {
    const base = { THINGS_EMAIL: FAKE_THINGS_EMAIL } as Parameters<typeof getThingsConfigStatus>[0];
    expect(getThingsConfigStatus({ ...base, THINGS_PASSWORD: "pässw🔒rd" })).toEqual({ configured: true });
    expect(getThingsConfigStatus({ ...base, THINGS_PASSWORD: "bad\rvalue" })).toMatchObject({
      configured: false, error: { code: "invalid_password_header" },
    });
  });
  it("sends the Things Cloud password auth header", async () => {
    const cloud = installFakeThingsCloud();
    const client = createFakeClient();

    await client.verifyAccount();

    expect(cloud.requests[0]?.authorization).toBe(
      `Password ${FAKE_THINGS_PASSWORD}`,
    );
    expect(cloud.requests[0]?.userAgent).toBe("ThingsMac/32209501");
    expect(cloud.requests[0]?.thingsClientInfo).toBeTruthy();
  });

  it.each(["GET", "POST"])("supports Unicode credentials with the TLS transport for %s", async method => {
    const password = "pässw🔒rd";
    const fetchImpl = vi.fn(async () => new Response("{}"));
    const utf8FetchImpl = vi.fn(async (_url: string, _init: { headers: Record<string, string> }) => new Response(method === "GET"
      ? '{"history-key":"active-history"}' : '{"server-head-index":6}'));
    const client = createThingsClient(FAKE_THINGS_EMAIL, password, {
      baseUrl: FAKE_THINGS_BASE_URL, fetchImpl, utf8FetchImpl,
    });
    if (method === "GET") await client.verifyAccount();
    else await expect(client.commitHistory("active-history", 5, { synthetic: {} })).resolves.toEqual({ serverHeadIndex: 6 });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(utf8FetchImpl).toHaveBeenCalledTimes(1);
    expect(utf8FetchImpl.mock.calls[0]?.[1].headers.Authorization).toBe(`Password ${password}`);
    expect(client.diagnostics[0]).toMatchObject({ method, status: 200, retryable: false });
  });

  it.each(["bad\nvalue", "bad\rvalue", "bad\0value", "bad\tvalue", "bad\u007fvalue"])(
    "rejects header control characters without exposing credentials", async password => {
      const fetchImpl = vi.fn(async () => new Response("{}"));
      const utf8FetchImpl = vi.fn(async () => new Response("{}"));
      const client = createThingsClient(FAKE_THINGS_EMAIL, password, { fetchImpl, utf8FetchImpl });
      await expect(client.verifyAccount()).rejects.toMatchObject({
        code: "invalid_password_header", terminal: true, retryable: false,
        message: expect.not.stringContaining(password),
      });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(utf8FetchImpl).not.toHaveBeenCalled();
    },
  );

  it("does not retry a Unicode-authenticated POST after transport failure", async () => {
    const utf8FetchImpl = vi.fn(async () => { throw new Error("Synthetic lost response"); });
    const client = createThingsClient(FAKE_THINGS_EMAIL, "pässw🔒rd", {
      utf8FetchImpl, maxAttempts: 3, sleep: async () => undefined,
    });
    await expect(client.commitHistory("active-history", 5, { synthetic: {} })).rejects.toMatchObject({ code: "network" });
    expect(utf8FetchImpl).toHaveBeenCalledTimes(1);
    expect(client.diagnostics).toHaveLength(1);
    expect(client.diagnostics[0]?.retryable).toBe(false);
  });

  it("preserves a long Retry-After from the Unicode transport without immediate retry", async () => {
    const utf8FetchImpl = vi.fn(async () => new Response("{}", { status: 429, headers: { "Retry-After": "60" } }));
    const sleep = vi.fn(async () => undefined);
    const client = createThingsClient(FAKE_THINGS_EMAIL, "pässw🔒rd", { utf8FetchImpl, sleep });
    await expect(client.verifyAccount()).rejects.toMatchObject({ code: 429, retryAfterMs: 60000 });
    expect(utf8FetchImpl).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("constructs URLs for account, history, metadata, and item pages", async () => {
    const cloud = installFakeThingsCloud();
    const client = createFakeClient();

    await client.verifyAccount();
    await client.listHistoryKeys();
    await client.getHistoryMeta("active-history");
    await client.fetchItemsPage("active-history", 2);

    expect(cloud.requests.map((request) => request.url)).toEqual([
      `${FAKE_THINGS_BASE_URL}/account/${encodeURIComponent(FAKE_THINGS_EMAIL)}`,
      `${FAKE_THINGS_BASE_URL}/account/${encodeURIComponent(
        FAKE_THINGS_EMAIL,
      )}/own-history-keys`,
      `${FAKE_THINGS_BASE_URL}/history/active-history`,
      `${FAKE_THINGS_BASE_URL}/history/active-history/items?start-index=2`,
    ]);
  });

  it("verifies, selects the best history, and reads a page", async () => {
    installFakeThingsCloud();
    const client = createFakeClient();

    await expect(client.verifyAccount()).resolves.toBeUndefined();
    await expect(client.listHistoryKeys()).resolves.toEqual([
      "old-history",
      "active-history",
    ]);
    await expect(client.selectBestHistory()).resolves.toMatchObject({
      id: "active-history",
      meta: { latestServerIndex: 5 },
    });

    const page = await client.fetchItemsPage("active-history", 0);
    expect(page["current-item-index"]).toBe(1);
    expect(page.items).toHaveLength(2);
  });

  it("falls back to the account history key when own history keys are unavailable", async () => {
    const cloud = installFakeThingsCloud({
      historyKeysStatus: 404,
      accountHistoryKey: "active-history",
    });
    const client = createFakeClient();

    await client.verifyAccount();
    await expect(client.selectBestHistory()).resolves.toMatchObject({
      id: "active-history",
      meta: { latestServerIndex: 5 },
    });

    expect(cloud.requests.map((request) => request.url)).toEqual([
      `${FAKE_THINGS_BASE_URL}/account/${encodeURIComponent(FAKE_THINGS_EMAIL)}`,
      `${FAKE_THINGS_BASE_URL}/account/${encodeURIComponent(
        FAKE_THINGS_EMAIL,
      )}/own-history-keys`,
      `${FAKE_THINGS_BASE_URL}/history/active-history`,
    ]);
  });

  it("normalizes live history metadata latest-server-index", async () => {
    installFakeThingsCloud({
      histories: {
        live: {
          meta: { "latest-server-index": 42 },
          pages: {},
        },
      },
    });
    const client = createFakeClient();

    await expect(client.getHistoryMeta("live")).resolves.toMatchObject({
      latestServerIndex: 42,
    });
  });

  it("classifies terminal and retryable errors", () => {
    expect(isTerminalError(400)).toBe(true);
    expect(isTerminalError(401)).toBe(true);
    expect(isTerminalError(403)).toBe(true);
    expect(isTerminalError(404)).toBe(true);
    expect(isTerminalError("invalid_password_header")).toBe(true);
    expect(isRetryableError(429)).toBe(true);
    expect(isRetryableError(500)).toBe(true);
    expect(isRetryableError(502)).toBe(true);
    expect(isRetryableError(503)).toBe(true);
    expect(isRetryableError(504)).toBe(true);
    expect(isRetryableError("network")).toBe(true);
    expect(isRetryableError("timeout")).toBe(true);
  });

  it.each([400, 401, 403] as const)(
    "treats %s as terminal until credentials or config change",
    async (status) => {
      installFakeThingsCloud({ verifyStatus: status });
      const client = createFakeClient();

      await expect(client.verifyAccount()).rejects.toMatchObject({
        code: status,
        retryable: false,
        terminal: true,
      });
    },
  );

  it.each([429, 500] as const)(
    "classifies %s responses as retryable",
    async (status) => {
      installFakeThingsCloud({ verifyStatus: status });
      const client = createFakeClient({ maxAttempts: 1 });

      await expect(client.verifyAccount()).rejects.toMatchObject({
        code: status,
        retryable: true,
        terminal: false,
      });
    },
  );

  it("classifies network failures as retryable", async () => {
    installFakeThingsCloud({
      failures: [
        {
          pathIncludes: "/account/",
          times: 1,
          networkError: new TypeError("connection reset"),
        },
      ],
    });
    const client = createFakeClient({ maxAttempts: 1 });

    await expect(client.verifyAccount()).rejects.toMatchObject({
      code: "network",
      retryable: true,
      terminal: false,
    });
  });

  it("respects Retry-After before retrying", async () => {
    const sleep = vi.fn(async () => undefined);
    installFakeThingsCloud({
      failures: [
        {
          pathIncludes: "/account/",
          times: 1,
          status: 429,
          retryAfter: "2",
        },
      ],
    });
    const client = createFakeClient({ sleep });

    await client.verifyAccount();

    expect(sleep).toHaveBeenCalledWith(2_000);
  });

  it("selects the history with the highest server index", async () => {
    installFakeThingsCloud({
      histories: {
        low: { meta: { latestServerIndex: 3 }, pages: {} },
        high: { meta: { latestServerIndex: 99 }, pages: {} },
        middle: { meta: { latestServerIndex: 12 }, pages: {} },
      },
    });
    const client = createFakeClient();

    await expect(client.selectBestHistory()).resolves.toMatchObject({
      id: "high",
      meta: { latestServerIndex: 99 },
    });
  });

  it("fetches history pages by start-index", async () => {
    installFakeThingsCloud();
    const client = createFakeClient();

    const first = await client.fetchItemsPage("active-history", 0);
    const second = await client.fetchItemsPage("active-history", 2);
    const terminal = await client.fetchItemsPage("active-history", 5);

    expect(first.items).toHaveLength(2);
    expect(second.items).toHaveLength(3);
    expect(terminal.items).toEqual([]);
  });

  it("propagates the original page 404 without switching history or reusing its cursor", async () => {
    const histories = createDefaultHistories();
    const cloud = installFakeThingsCloud({
      historyKeys: ["active-history"],
      histories,
    });
    const client = createFakeClient();

    await expect(client.fetchItemsPage("stale-history", 2)).rejects.toMatchObject({
      code: 404,
      status: 404,
      terminal: true,
    });
    expect(cloud.requests.map((request) => request.url)).toEqual([
      `${FAKE_THINGS_BASE_URL}/history/stale-history/items?start-index=2`,
    ]);
  });

  it("treats repeated selected-history 404s as terminal", async () => {
    installFakeThingsCloud({
      historyKeys: ["missing-history"],
      histories: {},
    });
    const client = createFakeClient();

    await expect(client.fetchItemsPage("stale-history", 0)).rejects.toMatchObject({
      code: 404,
      terminal: true,
    });
  });

  it("reports malformed JSON as terminal", async () => {
    installFakeThingsCloud({
      failures: [
        {
          pathIncludes: "/account/",
          times: 1,
          malformedJson: true,
        },
      ],
    });
    const client = createFakeClient();

    await expect(client.verifyAccount()).rejects.toMatchObject({
      code: "malformed_json",
      terminal: true,
    });
  });

  it("rejects an empty history key list", async () => {
    installFakeThingsCloud({ historyKeys: [] });
    const client = createFakeClient();

    await expect(client.listHistoryKeys()).rejects.toMatchObject({
      code: "empty_history_keys",
      terminal: true,
    });
  });

  it("caps exponential backoff while preserving the server's Retry-After", () => {
    expect(computeBackoffDelayMs(99)).toBeLessThanOrEqual(5_000);
    expect(computeBackoffDelayMs(1, 60_000)).toBe(60_000);
  });

  it("returns long Retry-After deadlines for the scheduler without retrying early", async () => {
    const sleep = vi.fn(async () => undefined);
    const cloud = installFakeThingsCloud({
      failures: [{ pathIncludes: "/account/", times: 1, status: 429, retryAfter: "600" }],
    });
    const client = createFakeClient({ sleep });
    const startedAt = Date.now();

    let failure: unknown;
    try {
      await client.verifyAccount();
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(ThingsClientError);
    expect(failure).toMatchObject({ code: 429, retryable: true, retryAfterMs: 600_000 });
    expect((failure as ThingsClientError).retryAt).toBeGreaterThanOrEqual(startedAt + 600_000);
    expect((failure as ThingsClientError).retryAt).toBeLessThanOrEqual(Date.now() + 600_000);
    expect(sleep).not.toHaveBeenCalled();
    expect(cloud.requests).toHaveLength(1);
  });

  it("preserves an HTTP-date Retry-After deadline on the final attempt", async () => {
    const retryDate = new Date(Date.now() + 600_000);
    installFakeThingsCloud({
      failures: [{ pathIncludes: "/account/", times: 1, status: 503, retryAfter: retryDate.toUTCString() }],
    });
    const client = createFakeClient({ maxAttempts: 1 });

    let failure: unknown;
    try {
      await client.verifyAccount();
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: 503, retryable: true });
    const retryAt = (failure as ThingsClientError).retryAt;
    const serverDeadline = Math.floor(retryDate.getTime() / 1000) * 1000;
    expect(retryAt).toBeGreaterThanOrEqual(serverDeadline);
    expect(retryAt).toBeLessThanOrEqual(serverDeadline + 100);
  });

  it.each(["GET", "POST"] as const)("times out a stalled %s body after headers", async (method) => {
    let requestSignal: AbortSignal | null | undefined;
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      requestSignal = init?.signal;
      return {
        ok: true,
        status: 200,
        json: () => new Promise<unknown>(() => undefined),
      } as Response;
    });
    const client = createFakeClient({ fetchImpl, requestTimeoutMs: 10, maxAttempts: 1 });

    const request = method === "POST"
      ? client.commitHistory("active-history", 5, { items: [] })
      : client.verifyAccount();
    await expect(request).rejects.toMatchObject({ code: "timeout" });
    expect(requestSignal?.aborted).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(client.diagnostics).toMatchObject([{ method, status: 200, errorCode: "timeout" }]);
  });

  it("never replays a commit when its response body times out", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: () => new Promise<unknown>(() => undefined),
    }) as Response);
    const client = createFakeClient({ fetchImpl, requestTimeoutMs: 10, maxAttempts: 3 });

    await expect(client.commitHistory("active-history", 5, { items: [] }))
      .rejects.toMatchObject({ code: "timeout" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(client.diagnostics[0]?.retryable).toBe(false);
  });

  it("does not retry bad credentials", async () => {
    const cloud = installFakeThingsCloud({ verifyStatus: 401 });
    const client = createFakeClient();

    await expect(client.verifyAccount()).rejects.toBeInstanceOf(ThingsClientError);

    expect(cloud.requests).toHaveLength(1);
  });

  it("keeps secrets out of redacted diagnostics", async () => {
    installFakeThingsCloud({ verifyStatus: 401 });
    const client = createFakeClient();

    await expect(client.verifyAccount()).rejects.toBeInstanceOf(ThingsClientError);

    const diagnosticsJson = JSON.stringify(client.diagnostics);
    expect(diagnosticsJson).not.toContain(FAKE_THINGS_PASSWORD);
    expect(diagnosticsJson).not.toContain(FAKE_THINGS_EMAIL);
    expect(diagnosticsJson.toLowerCase()).not.toContain("authorization");
    expect(client.diagnostics).toMatchInlineSnapshot(`
      [
        {
          "attempt": 0,
          "errorCode": 401,
          "method": "GET",
          "retryable": false,
          "status": 401,
          "url": "https://things.test/version/1/account/[email]",
        },
      ]
    `);
  });
});

// A normal test run must never contact the user's Things account just because
// local development credentials happen to be present.
const liveCredentials =
  process.env.THINGS_MCP_RUN_LIVE_TEST === "1" ? loadDevVars() : undefined;

describe("Things Cloud live path", () => {
  it.skipIf(liveCredentials === undefined)(
    "can verify real credentials when explicitly opted in",
    async () => {
      if (liveCredentials === undefined) {
        return;
      }
      const client = createThingsClient(
        liveCredentials.email,
        liveCredentials.password,
      );

      await expect(client.verifyAccount()).resolves.toBeUndefined();
    },
  );
});

function loadDevVars(): { email: string; password: string } | undefined {
  try {
    const contents = readFileSync(join(process.cwd(), ".dev.vars"), "utf8");
    const vars = Object.fromEntries(
      contents
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#"))
        .filter((line) => line.includes("="))
        .map((line) => {
          const separator = line.indexOf("=");
          return [line.slice(0, separator), line.slice(separator + 1)];
        }),
    );
    const email = unquote(vars.THINGS_EMAIL);
    const password = unquote(vars.THINGS_PASSWORD);
    return email && password ? { email, password } : undefined;
  } catch {
    return undefined;
  }
}

function unquote(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}
