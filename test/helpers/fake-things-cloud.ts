import { afterEach, vi } from "vitest";
import {
  EntityType,
  HistoryOperation,
  StartBucket,
  TaskSchedule,
  TaskStatus,
  TaskType,
  type HistoryKeysResponse,
  type HistoryMetaResponse,
  type HistoryPageResponse,
  type HistorySlot,
} from "../../src/things/types";

export const FAKE_THINGS_BASE_URL = "https://things.test/version/1";
export const FAKE_THINGS_EMAIL = "person@example.test";
export const FAKE_THINGS_PASSWORD = "correct horse battery staple";

export interface FakeThingsRequest {
  url: string;
  method: string;
  appId: string | null;
  appInstanceId: string | null;
  authorization: string | null;
  contentEncoding: string | null;
  contentType: string | null;
  pushPriority: string | null;
  schema: string | null;
  thingsClientInfo: string | null;
  userAgent: string | null;
}

export interface FakeThingsCommit {
  ancestorIndex: string | null;
  body: Record<string, unknown>;
  count: string | null;
  request: FakeThingsRequest;
}

interface FakeHistory {
  meta:
    | HistoryMetaResponse
    | { "latest-server-index": number }
    | { "server-head": number };
  pages: Record<number, HistoryPageResponse>;
}

interface QueuedFailure {
  pathIncludes: string;
  times: number;
  status?: number;
  retryAfter?: string;
  networkError?: Error;
  malformedJson?: boolean;
}

interface FakeThingsCloudOptions {
  verifyStatus?: number;
  accountHistoryKey?: string;
  historyKeysStatus?: number;
  historyKeys?: HistoryKeysResponse;
  histories?: Record<string, FakeHistory>;
  failures?: QueuedFailure[];
  applyCommits?: boolean;
  commitSchema?: number;
}

let activeFetchSpy: ReturnType<typeof vi.spyOn> | undefined;

afterEach(() => {
  activeFetchSpy?.mockRestore();
  activeFetchSpy = undefined;
});

export function installFakeThingsCloud(options: FakeThingsCloudOptions = {}) {
  const requests: FakeThingsRequest[] = [];
  const commits: FakeThingsCommit[] = [];
  const histories = options.histories ?? createDefaultHistories();
  const historyKeys = options.historyKeys ?? Object.keys(histories);
  const failures = (options.failures ?? []).map((failure) => ({ ...failure }));

  activeFetchSpy?.mockRestore();
  activeFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = requestUrl(input);
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      const fakeRequest = {
        url,
        method,
        appId: headers.get("app-id"),
        appInstanceId: headers.get("app-instance-id"),
        authorization: headers.get("authorization"),
        contentEncoding: headers.get("content-encoding"),
        contentType: headers.get("content-type"),
        pushPriority: headers.get("push-priority"),
        schema: headers.get("schema"),
        thingsClientInfo: headers.get("things-client-info"),
        userAgent: headers.get("user-agent"),
      };
      requests.push(fakeRequest);

      const parsed = new URL(url);
      const failure = consumeFailure(failures, parsed.pathname);
      if (failure?.networkError) {
        throw failure.networkError;
      }
      if (failure?.malformedJson) {
        return textResponse("not json", 200);
      }
      if (failure?.status) {
        return jsonResponse(
          { error: `configured ${failure.status}` },
          failure.status,
          retryAfterHeaders(failure.retryAfter),
        );
      }

      const accountPrefix = "/version/1/account/";
      if (parsed.pathname.startsWith(accountPrefix)) {
        const afterAccount = parsed.pathname.slice(accountPrefix.length);
        if (afterAccount.endsWith("/own-history-keys")) {
          if (options.historyKeysStatus) {
            return jsonResponse({ error: "history key error" }, options.historyKeysStatus);
          }
          return jsonResponse(historyKeys);
        }
        if (options.verifyStatus) {
          return jsonResponse({ error: "verify error" }, options.verifyStatus);
        }
        return jsonResponse({
          ok: true,
          "history-key": options.accountHistoryKey ?? "active-history",
        });
      }

      const historyPrefix = "/version/1/history/";
      if (parsed.pathname.startsWith(historyPrefix)) {
        const afterHistory = parsed.pathname.slice(historyPrefix.length);
        const [historyId, rest] = afterHistory.split("/");
        if (historyId === undefined) {
          return jsonResponse({ error: "missing history id" }, 404);
        }
        const history = histories[decodeURIComponent(historyId)];
        if (history === undefined) {
          return jsonResponse({ error: "not found" }, 404);
        }

        if (rest === undefined) {
          return jsonResponse(toWireHistoryMeta(history.meta));
        }

        if (rest === "items") {
          const startIndex = Number(parsed.searchParams.get("start-index") ?? "0");
          const page = history.pages[startIndex] ?? {
            "current-item-index": startIndex - 1,
            items: [],
          };
          return jsonResponse(page);
        }

        if (rest === "commit" && method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          commits.push({
            ancestorIndex: parsed.searchParams.get("ancestor-index"),
            body,
            count: parsed.searchParams.get("_cnt"),
            request: fakeRequest,
          });
          const head = historyMetaIndex(history.meta);
          if (options.applyCommits) {
            // Behave like the real service: the commit becomes the next
            // history slot, so a later sync reads it back.
            history.pages[head] = { "current-item-index": head + 1, items: [body as HistorySlot], schema: 301 };
            history.meta = { latestServerIndex: head + 1 };
          }
          return jsonResponse({ "server-head-index": head + 1, schema: options.commitSchema });
        }
      }

      return jsonResponse({ error: "not found" }, 404);
    },
  );

  return {
    commits,
    requests,
    fetchSpy: activeFetchSpy,
  };
}

function toWireHistoryMeta(
  meta: FakeHistory["meta"],
): { "latest-server-index": number } | { "server-head": number } {
  if ("latestServerIndex" in meta) {
    return { "latest-server-index": meta.latestServerIndex };
  }
  return meta;
}

function historyMetaIndex(meta: FakeHistory["meta"]): number {
  if ("latestServerIndex" in meta) {
    return meta.latestServerIndex;
  }
  if ("latest-server-index" in meta) {
    return meta["latest-server-index"];
  }
  return meta["server-head"];
}

export function createDefaultHistories(): Record<string, FakeHistory> {
  return {
    "old-history": {
      meta: { latestServerIndex: 1 },
      pages: {
        0: {
          "current-item-index": 0,
          items: [areaSlot],
          schema: 301,
        },
        1: {
          "current-item-index": 0,
          items: [],
          schema: 301,
        },
      },
    },
    "active-history": {
      meta: { latestServerIndex: 5 },
      pages: {
        0: {
          "current-item-index": 1,
          items: [areaSlot, tagAndProjectSlot],
          schema: 301,
        },
        2: {
          "current-item-index": 4,
          items: [inboxAndTodayTasksSlot, upcomingAndCompletedTasksSlot, tombstoneSlot],
          schema: 301,
        },
        5: {
          "current-item-index": 4,
          items: [],
          schema: 301,
        },
      },
    },
  };
}

function consumeFailure(
  failures: QueuedFailure[],
  pathname: string,
): QueuedFailure | undefined {
  const failure = failures.find(
    (candidate) =>
      candidate.times > 0 && pathname.includes(candidate.pathIncludes),
  );
  if (failure === undefined) {
    return undefined;
  }
  failure.times -= 1;
  return failure;
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

function jsonResponse(
  body: unknown,
  status = 200,
  headers?: HeadersInit,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      ...headers,
    },
  });
}

function textResponse(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "application/json",
    },
  });
}

function retryAfterHeaders(retryAfter?: string): HeadersInit | undefined {
  return retryAfter === undefined ? undefined : { "retry-after": retryAfter };
}

const areaSlot: HistorySlot = {
  "area-home": {
    t: HistoryOperation.Create,
    e: EntityType.Area,
    p: { tt: "Home", ix: 0 },
  },
};

const tagAndProjectSlot: HistorySlot = {
  "tag-errands": {
    t: HistoryOperation.Create,
    e: EntityType.Tag,
    p: { tt: "Errands", ix: 0 },
  },
  "project-renovation": {
    t: HistoryOperation.Create,
    e: EntityType.Task,
    p: {
      tt: "Renovation",
      ar: ["area-home"],
      tp: TaskType.Project,
      st: TaskSchedule.Anytime,
      ss: TaskStatus.Pending,
      ix: 0,
    },
  },
};

const inboxAndTodayTasksSlot: HistorySlot = {
  "task-inbox": {
    t: HistoryOperation.Create,
    e: EntityType.Task,
    p: {
      tt: "Loose inbox task",
      st: TaskSchedule.Inbox,
      ss: TaskStatus.Pending,
      ix: 1,
    },
  },
  "task-today": {
    t: HistoryOperation.Create,
    e: EntityType.Task,
    p: {
      tt: "Call the electrician",
      st: TaskSchedule.Anytime,
      ss: TaskStatus.Pending,
      tir: Date.UTC(2026, 0, 1) / 1000,
      ti: 0,
      tg: ["tag-errands"],
    },
  },
};

const upcomingAndCompletedTasksSlot: HistorySlot = {
  "task-upcoming": {
    t: HistoryOperation.Create,
    e: EntityType.Task,
    p: {
      tt: "Buy paint",
      st: TaskSchedule.Someday,
      ss: TaskStatus.Pending,
      sr: Date.UTC(2026, 0, 2) / 1000,
      pr: ["project-renovation"],
      sb: StartBucket.Normal,
    },
  },
  "task-completed": {
    t: HistoryOperation.Modify,
    e: EntityType.Task,
    p: {
      tt: "Measure room",
      st: TaskSchedule.Anytime,
      ss: TaskStatus.Completed,
    },
  },
};

const tombstoneSlot: HistorySlot = {
  "task-deleted": {
    t: HistoryOperation.Delete,
    e: EntityType.Task,
    p: {},
  },
};
