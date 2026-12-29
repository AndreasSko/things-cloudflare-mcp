import {
  type HistoryKeysResponse,
  type HistoryMetaResponse,
  type HistoryPageResponse,
  extractHistoryKeyIds,
} from "./types";
import { fetchUtf8Headers } from "./utf8-transport";

const DEFAULT_BASE_URL = "https://cloud.culturedcode.com/version/1";
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const MAX_BACKOFF_DELAY_MS = 5_000;
const THINGS_USER_AGENT = "ThingsMac/32209501";
const THINGS_CLIENT_INFO = {
  dm: "MacBookPro18,3",
  lr: "US",
  nf: true,
  nk: true,
  nn: "ThingsMac",
  nv: "32209501",
  on: "macOS",
  ov: "15.7.3",
  pl: "en-US",
  ul: "en-Latn-US",
};

export type ErrorCode =
  | 400
  | 401
  | 403
  | 404
  | 429
  | 500
  | 502
  | 503
  | 504
  | "empty_history_keys"
  | "malformed_json"
  | "network"
  | "timeout"
  | "unexpected_response"
  | "unsupported_history_schema"
  | "invalid_password_header";

export interface SelectedHistory {
  id: string;
  meta: HistoryMetaResponse;
}

export interface ThingsRequestDiagnostic {
  method: string;
  url: string;
  status?: number;
  errorCode?: ErrorCode;
  attempt: number;
  retryable: boolean;
}

export interface ThingsClient {
  readonly diagnostics: ThingsRequestDiagnostic[];
  verifyAccount(): Promise<void>;
  listHistoryKeys(): Promise<string[]>;
  getHistoryMeta(historyId: string): Promise<HistoryMetaResponse>;
  selectBestHistory(): Promise<SelectedHistory>;
  commitHistory(
    historyId: string,
    ancestorIndex: number,
    body: Record<string, unknown>,
  ): Promise<{ serverHeadIndex: number }>;
  fetchItemsPage(
    historyId: string,
    startIndex: number,
  ): Promise<HistoryPageResponse>;
}

interface AccountVerifyResponse {
  "history-key"?: unknown;
}

interface RawHistoryMetaResponse {
  "server-head"?: unknown;
  "latest-server-index"?: unknown;
}

interface CommitHistoryResponse {
  "server-head-index"?: unknown;
}

type ResponseKind = "account" | "history_keys" | "metadata" | "page" | "commit";

export interface CompatibilityIssue {
  endpoint: ResponseKind;
  problem: "schema" | "envelope" | "entry";
  schema: number | "absent" | "invalid";
}

function incompatible(endpoint: ResponseKind, problem: CompatibilityIssue["problem"], response: unknown): never {
  // Never copy arbitrary strings, identifiers or payloads into diagnostics.
  const value = response && typeof response === "object" && Object.hasOwn(response, "schema")
    ? (response as { schema: unknown }).schema : undefined;
  const schema = value === undefined ? "absent" : typeof value === "number" && Number.isSafeInteger(value) ? value : "invalid";
  throw new ThingsClientError("Things Cloud response is incompatible", {
    code: "unsupported_history_schema", compatibilityIssue: { endpoint, problem, schema },
  });
}

function assertSupportedResponseSchema(response: unknown, endpoint: ResponseKind): void {
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    incompatible(endpoint, "envelope", response);
  }
  if (!Object.hasOwn(response, "schema")) return;
  // Both populated and terminal history pages advertise 301 in production.
  // This observation does not extend to other endpoints.
  const schema = (response as { schema: unknown }).schema;
  if (schema !== 1 && !(endpoint === "page" && schema === 301)) {
    incompatible(endpoint, "schema", response);
  }
}

interface ThingsClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  utf8FetchImpl?: typeof fetchUtf8Headers;
  maxAttempts?: number;
  requestTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export class ThingsClientError extends Error {
  readonly compatibilityIssue: CompatibilityIssue | undefined;
  readonly code: ErrorCode;
  readonly status: number | undefined;
  readonly retryable: boolean;
  readonly terminal: boolean;
  readonly retryAfterMs: number | undefined;
  readonly retryAt: number | undefined;

  constructor(
    message: string,
    options: {
      compatibilityIssue?: CompatibilityIssue;
      code: ErrorCode;
      status?: number;
      cause?: unknown;
      retryAfterMs?: number;
    },
  ) {
    super(message, { cause: options.cause });
    this.name = "ThingsClientError";
    this.compatibilityIssue = options.compatibilityIssue;
    this.code = options.code;
    this.status = options.status;
    this.retryable = isRetryableError(options.code);
    this.terminal = isTerminalError(options.code);
    this.retryAfterMs = options.retryAfterMs;
    this.retryAt = options.retryAfterMs === undefined
      ? undefined
      : Date.now() + options.retryAfterMs;
  }
}

export function isRetryableError(code: ErrorCode): boolean {
  return (
    code === 429 ||
    code === 500 ||
    code === 502 ||
    code === 503 ||
    code === 504 ||
    code === "network" ||
    code === "timeout"
  );
}

export function isTerminalError(code: ErrorCode): boolean {
  return (
    code === "invalid_password_header" ||
    code === 400 ||
    code === 401 ||
    code === 403 ||
    code === 404 ||
    code === "empty_history_keys" ||
    code === "malformed_json" ||
    code === "unexpected_response" ||
    code === "unsupported_history_schema"
  );
}

export function computeBackoffDelayMs(
  attempt: number,
  retryAfterMs?: number,
): number {
  if (retryAfterMs !== undefined) {
    return Math.max(0, retryAfterMs);
  }

  const safeAttempt = Math.max(0, attempt);
  const exponential = Math.min(250 * 2 ** safeAttempt, MAX_BACKOFF_DELAY_MS);
  const jitter = Math.floor(Math.random() * Math.min(250, exponential));
  return Math.min(exponential + jitter, MAX_BACKOFF_DELAY_MS);
}

export function createThingsClient(
  email: string,
  password: string,
  options: ThingsClientOptions = {},
): ThingsClient {
  const baseUrl = trimTrailingSlash(options.baseUrl ?? DEFAULT_BASE_URL);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const utf8FetchImpl = options.utf8FetchImpl ?? fetchUtf8Headers;
  const needsUtf8Transport = /[^\x00-\x7f]/.test(password);
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const sleep = options.sleep ?? defaultSleep;
  const diagnostics: ThingsRequestDiagnostic[] = [];
  const authHeader = `Password ${password}`;
  const clientInfoHeader = encodeBase64(JSON.stringify(THINGS_CLIENT_INFO));
  let accountHistoryKey: string | undefined;

  async function requestJson<T>(
    path: string,
    init: { body?: unknown; headers?: Record<string, string>; method?: string } = {},
  ): Promise<T> {
    // Header control characters are invalid in either transport. Unicode is
    // valid Things authentication and must retain its original UTF-8 bytes.
    if (/[\x00-\x1f\x7f]/.test(password)) {
      throw new ThingsClientError(
        "The configured Things password contains invalid HTTP header control characters.",
        { code: "invalid_password_header" },
      );
    }
    const url = `${baseUrl}${path}`;
    const redactedUrl = redactUrl(url, email);
    const method = init.method ?? "GET";
    // A commit can succeed even when its response is lost. Never replay a POST.
    const requestAttempts = method === "POST" ? 1 : maxAttempts;
    let lastError: ThingsClientError | undefined;

    for (let attempt = 0; attempt < requestAttempts; attempt += 1) {
      let response: Response | undefined;
      let body: T | undefined;
      try {
        const headers: Record<string, string> = {
          Authorization: authHeader,
          Accept: "application/json",
          "Accept-Charset": "UTF-8",
          "Accept-Language": "en-US,en;q=0.9",
          "Things-Client-Info": clientInfoHeader,
          "User-Agent": THINGS_USER_AGENT,
          ...init.headers,
        };
        const requestInit: RequestInit = {
          method,
          headers: {
            ...headers,
          },
        };
        if (init.body !== undefined) {
          requestInit.body = JSON.stringify(init.body);
        }
        await withRequestDeadline(requestTimeoutMs, async (signal) => {
          // workerd can log a non-ASCII Authorization value from Headers.
          // The TLS transport writes identical UTF-8 bytes without that API.
          response = needsUtf8Transport
            ? await utf8FetchImpl(url, { method, headers, signal,
              ...(typeof requestInit.body === "string" ? { body: requestInit.body } : {}) })
            : await fetchImpl(url, { ...requestInit, signal });
          if (response.ok) {
            try {
              body = (await response.json()) as T;
            } catch (error) {
              if (error instanceof SyntaxError) {
                throw new ThingsClientError("Things Cloud returned malformed JSON", {
                  code: "malformed_json",
                  cause: error,
                });
              }
              throw error;
            }
          }
        });
      } catch (error) {
        const code = isThingsClientError(error)
          ? error.code
          : isAbortLikeError(error) ? "timeout" : "network";
        lastError = isThingsClientError(error)
          ? error
          : new ThingsClientError(`Things Cloud request failed: ${code}`, {
            code,
            cause: error,
          });
        diagnostics.push({
          method,
          url: redactedUrl,
          attempt,
          errorCode: code,
          ...(response === undefined ? {} : { status: response.status }),
          retryable: method !== "POST" && isRetryableError(code),
        });

        if (!shouldRetry(code, attempt, requestAttempts)) {
          throw lastError;
        }
        await sleep(computeBackoffDelayMs(attempt));
        continue;
      }

      if (response === undefined) {
        throw new ThingsClientError("Things Cloud response was unavailable", {
          code: "unexpected_response",
        });
      }

      if (!response.ok) {
        const code = statusToErrorCode(response.status);
        const retryAfterMs = parseRetryAfter(response);
        lastError = new ThingsClientError(
          `Things Cloud request failed with ${response.status}`,
          {
            code,
            status: response.status,
            ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
          },
        );
        diagnostics.push({
          method,
          url: redactedUrl,
          status: response.status,
          attempt,
          errorCode: code,
          retryable: method !== "POST" && isRetryableError(code),
        });

        // Long server backoffs belong to the alarm scheduler, not this invocation.
        if (!shouldRetry(code, attempt, requestAttempts) ||
          (retryAfterMs !== undefined && retryAfterMs > MAX_BACKOFF_DELAY_MS)) {
          throw lastError;
        }
        await sleep(computeBackoffDelayMs(attempt, retryAfterMs));
        continue;
      }

      diagnostics.push({
        method,
        url: redactedUrl,
        status: response.status,
        attempt,
        retryable: false,
      });

      return body as T;
    }

    throw (
      lastError ??
      new ThingsClientError("Things Cloud request did not complete", {
        code: "unexpected_response",
      })
    );
  }

  async function verifyAccount(): Promise<void> {
    const response = await requestJson<AccountVerifyResponse>(
      `/account/${encodeURIComponent(email)}`,
    );
    assertSupportedResponseSchema(response, "account");
    if (
      typeof response["history-key"] === "string" &&
      response["history-key"].length > 0
    ) {
      accountHistoryKey = response["history-key"];
    }
  }

  async function listHistoryKeys(): Promise<string[]> {
    let response: HistoryKeysResponse;
    try {
      response = await requestJson<HistoryKeysResponse>(
        `/account/${encodeURIComponent(email)}/own-history-keys`,
      );
    } catch (error) {
      if (isThingsClientError(error) && error.code === 404) {
        if (accountHistoryKey === undefined) {
          await verifyAccount();
        }
        if (accountHistoryKey !== undefined) {
          return [accountHistoryKey];
        }
      }
      throw error;
    }
    if (!Array.isArray(response)) assertSupportedResponseSchema(response, "history_keys");
    const rawKeys = extractHistoryKeyIds(response);
    if (!Array.isArray(rawKeys) || rawKeys.some((key) => typeof key !== "string")) {
      incompatible("history_keys", "envelope", response);
    }
    const keys = rawKeys.filter((key) => key.length > 0);
    if (keys.length === 0 && accountHistoryKey !== undefined) {
      return [accountHistoryKey];
    }
    if (keys.length === 0) {
      throw new ThingsClientError("Things Cloud account has no history keys", {
        code: "empty_history_keys",
      });
    }
    return keys;
  }

  async function getHistoryMeta(historyId: string): Promise<HistoryMetaResponse> {
    const meta = await requestJson<RawHistoryMetaResponse>(
      `/history/${encodeURIComponent(historyId)}`,
    );
    assertSupportedResponseSchema(meta, "metadata");
    const latestServerIndex =
      typeof meta["latest-server-index"] === "number"
        ? meta["latest-server-index"]
        : meta["server-head"];
    if (typeof latestServerIndex !== "number") {
      incompatible("metadata", "envelope", meta);
    }
    return { latestServerIndex };
  }

  async function selectBestHistory(): Promise<SelectedHistory> {
    const keys = await listHistoryKeys();
    const histories = await Promise.all(
      keys.map(async (id) => ({ id, meta: await getHistoryMeta(id) })),
    );
    const best = histories.reduce<SelectedHistory | undefined>(
      (current, candidate) => {
        if (
          current === undefined ||
          candidate.meta.latestServerIndex > current.meta.latestServerIndex
        ) {
          return candidate;
        }
        return current;
      },
      undefined,
    );

    if (best === undefined) {
      throw new ThingsClientError("Things Cloud account has no history keys", {
        code: "empty_history_keys",
      });
    }
    return best;
  }

  async function fetchItemsPage(
    historyId: string,
    startIndex: number,
  ): Promise<HistoryPageResponse> {
    // The cursor belongs to this history. A replacement must be selected and
    // rebuilt explicitly by the caller before any of its pages are applied.
    return fetchItemsPageForHistory(historyId, startIndex);
  }

  async function commitHistory(
    historyId: string,
    ancestorIndex: number,
    body: Record<string, unknown>,
  ): Promise<{ serverHeadIndex: number }> {
    const response = await requestJson<CommitHistoryResponse>(
      `/history/${encodeURIComponent(historyId)}/commit?ancestor-index=${encodeURIComponent(
        String(ancestorIndex),
      )}&_cnt=1`,
      {
        body,
        headers: {
          "App-Id": "com.culturedcode.ThingsMac",
          "App-Instance-Id":
            "000000000000000000000000000000000000000000000000000000000000000-com.culturedcode.ThingsMac-000000000000000000000000000000000000000000000000000000000000000",
          "Content-Encoding": "UTF-8",
          "Content-Type": "application/json; charset=UTF-8",
          "Push-Priority": "5",
          Schema: "301",
        },
        method: "POST",
      },
    );

    assertSupportedResponseSchema(response, "commit");
    if (typeof response["server-head-index"] !== "number") {
      incompatible("commit", "envelope", response);
    }

    return { serverHeadIndex: response["server-head-index"] };
  }

  async function fetchItemsPageForHistory(
    historyId: string,
    startIndex: number,
  ): Promise<HistoryPageResponse> {
    const page = await requestJson<HistoryPageResponse>(
      `/history/${encodeURIComponent(historyId)}/items?start-index=${encodeURIComponent(
        String(startIndex),
      )}`,
    );
    assertSupportedResponseSchema(page, "page");
    if (!Array.isArray(page.items) || typeof page["current-item-index"] !== "number") {
      incompatible("page", "envelope", page);
    }
    // A changed envelope must not reach the permissive projection.
    for (const slot of page.items) {
      if (!slot || typeof slot !== "object" || Array.isArray(slot) ||
          Object.values(slot).some(entry => !entry || typeof entry !== "object" ||
            (typeof entry.e !== "number" && typeof entry.e !== "string") ||
            typeof entry.t !== "number" || !entry.p || typeof entry.p !== "object" || Array.isArray(entry.p))) {
        incompatible("page", "entry", page);
      }
    }
    return page;
  }

  return {
    diagnostics,
    verifyAccount,
    listHistoryKeys,
    getHistoryMeta,
    selectBestHistory,
    commitHistory,
    fetchItemsPage,
  };
}

function statusToErrorCode(status: number): ErrorCode {
  if (
    status === 400 ||
    status === 401 ||
    status === 403 ||
    status === 404 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  ) {
    return status;
  }
  return "unexpected_response";
}

function shouldRetry(
  code: ErrorCode,
  attempt: number,
  maxAttempts: number,
): boolean {
  return isRetryableError(code) && attempt + 1 < maxAttempts;
}

function parseRetryAfter(response: Response): number | undefined {
  const value = response.headers.get("retry-after");
  if (value === null) {
    return undefined;
  }

  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000);
  }

  const dateMs = Date.parse(value);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }

  return undefined;
}

function isThingsClientError(error: unknown): error is ThingsClientError {
  return error instanceof ThingsClientError;
}

function isAbortLikeError(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === "AbortError" || error.name === "TimeoutError"
    : error instanceof Error &&
        (error.name === "AbortError" || error.name === "TimeoutError");
}

async function withRequestDeadline<T>(
  timeoutMs: number,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      controller.abort();
      reject(new DOMException("Things Cloud request deadline exceeded", "TimeoutError"));
    }, timeoutMs);
  });
  try {
    // Fetch resolves at headers. Keep the deadline through body consumption,
    // even if a custom transport does not reject immediately when aborted.
    return await Promise.race([operation(controller.signal), deadline]);
  } finally {
    clearTimeout(timeout);
  }
}

function encodeBase64(value: string): string {
  if (typeof btoa === "function") {
    return btoa(value);
  }
  return Buffer.from(value, "utf8").toString("base64");
}

function redactUrl(url: string, email: string): string {
  return url.replace(encodeURIComponent(email), "[email]");
}

function trimTrailingSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
