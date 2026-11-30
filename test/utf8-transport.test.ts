import { describe, expect, it, vi } from "vitest";
import { fetchUtf8Headers } from "../src/things/utf8-transport";

type Connect = typeof import("cloudflare:sockets").connect;
type RequestInit = Parameters<typeof fetchUtf8Headers>[1];

const encoder = new TextEncoder();
const SYNTHETIC_PASSWORD = "pässwörd-🔒-東京";
const TEST_URL = "https://things.test/version/1/history/fake%2Fhistory/items?start-index=0";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function bytes(value: string): Uint8Array {
  return encoder.encode(value);
}

function joinBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function fragments(value: string, size: number): Uint8Array[] {
  const encoded = bytes(value);
  const result: Uint8Array[] = [];
  for (let offset = 0; offset < encoded.byteLength; offset += size) {
    result.push(encoded.slice(offset, offset + size));
  }
  return result;
}

function fixedResponse(body = "{}", headers = "", status = "200 OK"): string {
  return `HTTP/1.1 ${status}\r\nContent-Length: ${bytes(body).byteLength}\r\n${headers}\r\n${body}`;
}

function fakeSocket(
  chunks: readonly Uint8Array[],
  options: {
    opened?: Promise<unknown>;
    writeGate?: ReturnType<typeof deferred<void>>;
    keepReadableOpen?: boolean;
    rejectClosedOnClose?: boolean;
    readError?: Error;
    writeError?: Error;
  } = {},
) {
  const writes: Uint8Array[] = [];
  const connected = deferred<void>();
  const writeStarted = deferred<void>();
  const awaitingRead = deferred<void>();
  const closed = deferred<void>();
  let readController!: ReadableStreamDefaultController<Uint8Array>;
  let nextChunk = 0;
  let readableFinished = false;
  const cancel = vi.fn();
  const writableClose = vi.fn();
  const writableAbort = vi.fn();
  const readable = new ReadableStream<Uint8Array>(
    {
      start(controller) { readController = controller; },
      pull(controller) {
        if (options.readError) {
          readableFinished = true;
          controller.error(options.readError);
          return;
        }
        const chunk = chunks[nextChunk++];
        if (chunk) {
          controller.enqueue(chunk);
        } else if (options.keepReadableOpen) {
          awaitingRead.resolve();
        } else {
          readableFinished = true;
          controller.close();
        }
      },
      cancel(reason) { readableFinished = true; cancel(reason); },
    },
    { highWaterMark: 0 },
  );
  const writable = new WritableStream<Uint8Array>({
    async write(chunk) {
      writes.push(new Uint8Array(chunk));
      writeStarted.resolve();
      if (options.writeError) throw options.writeError;
      if (options.writeGate) await options.writeGate.promise;
    },
    close: writableClose,
    abort: writableAbort,
  });
  const close = vi.fn(async () => {
    options.writeGate?.resolve();
    if (!readableFinished) {
      readableFinished = true;
      readController.error(new Error("Synthetic socket closed"));
    }
    if (options.rejectClosedOnClose) closed.reject(new Error("Synthetic close rejection"));
    else closed.resolve();
  });
  const socket = {
    readable, writable,
    opened: options.opened ?? Promise.resolve({ localAddress: null, remoteAddress: null }),
    closed: closed.promise,
    close,
  } as unknown as ReturnType<Connect>;
  const connectImpl = vi.fn((..._arguments: Parameters<Connect>) => {
    connected.resolve();
    return socket;
  });
  return {
    socket, connectImpl: connectImpl as Connect, connectSpy: connectImpl,
    close, cancel, writableClose, writableAbort, writes,
    connected: connected.promise, writeStarted: writeStarted.promise,
    awaitingRead: awaitingRead.promise,
    enqueue(chunk: Uint8Array) { readController.enqueue(chunk); },
  };
}

function requestInit(overrides: Partial<RequestInit> = {}): RequestInit {
  return {
    method: "GET",
    headers: { Authorization: `Password ${SYNTHETIC_PASSWORD}` },
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function fetchFixture(raw: string | readonly Uint8Array[], init = requestInit()) {
  const fixture = fakeSocket(typeof raw === "string" ? [bytes(raw)] : raw);
  const response = await fetchUtf8Headers(TEST_URL, init, { connectImpl: fixture.connectImpl });
  return { response, fixture };
}

describe("UTF-8 socket transport request", () => {
  it("sends synthetic Unicode credentials and body as exact UTF-8 bytes over TLS", async () => {
    const body = JSON.stringify({ note: "Grüße ☃️", secret: SYNTHETIC_PASSWORD });
    const fixture = fakeSocket([bytes(fixedResponse())]);
    const NativeHeaders = Headers;
    const headersSpy = vi.spyOn(globalThis, "Headers") as unknown as {
      mock: { calls: unknown[][] };
      mockImplementation(implementation: (init?: HeadersInit) => Headers): unknown;
      mockRestore(): void;
    };
    headersSpy.mockImplementation(function (init) { return new NativeHeaders(init); });
    try {
      const response = await fetchUtf8Headers(
        "https://things.test:8443/path%2Fsegment?q=%C3%BC",
        requestInit({ method: "POST", body, headers: {
          Authorization: `Password ${SYNTHETIC_PASSWORD}`,
          "Content-Type": "application/json",
          "X-Client": "synthetic-test",
        } }),
        { connectImpl: fixture.connectImpl },
      );
      expect(await response.text()).toBe("{}");
      expect(fixture.connectSpy).toHaveBeenCalledWith(
        { hostname: "things.test", port: 8443 },
        expect.objectContaining({ secureTransport: "on" }),
      );
      const wire = joinBytes(fixture.writes);
      const requestText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(wire);
      const separator = requestText.indexOf("\r\n\r\n");
      expect(separator).toBeGreaterThan(0);
      const headerLines = requestText.slice(0, separator).split("\r\n");
      expect(headerLines[0]).toBe("POST /path%2Fsegment?q=%C3%BC HTTP/1.1");
      expect(headerLines).toHaveLength(8);
      expect(headerLines.slice(1)).toEqual(expect.arrayContaining([
        "Host: things.test:8443",
        "Connection: close",
        "Accept-Encoding: identity",
        `Content-Length: ${bytes(body).byteLength}`,
        `Authorization: Password ${SYNTHETIC_PASSWORD}`,
        "Content-Type: application/json",
        "X-Client: synthetic-test",
      ]));
      expect(wire).toEqual(bytes(`${headerLines.join("\r\n")}\r\n\r\n${body}`));
      expect(headersSpy.mock.calls.every((args) =>
        !JSON.stringify(args).includes(SYNTHETIC_PASSWORD),
      )).toBe(true);
      expect(fixture.close).toHaveBeenCalledTimes(1);
    } finally {
      headersSpy.mockRestore();
    }
  });

  it("uses the default HTTPS port and preserves the encoded request target", async () => {
    const { fixture } = await fetchFixture(fixedResponse());
    expect(fixture.connectSpy).toHaveBeenCalledWith(
      { hostname: "things.test", port: 443 },
      expect.objectContaining({ secureTransport: "on" }),
    );
    const wire = new TextDecoder().decode(joinBytes(fixture.writes));
    expect(wire).toContain("GET /version/1/history/fake%2Fhistory/items?start-index=0 HTTP/1.1\r\n");
    expect(wire).toContain("\r\nHost: things.test\r\n");
  });

  it.each([
    ["header name with space", { "Bad Name": "value" }],
    ["header name with colon", { "Bad:Name": "value" }],
    ["header name with Unicode", { "X-Ünicode": "value" }],
    ["CRLF injection", { Authorization: `Password ${SYNTHETIC_PASSWORD}\r\nInjected: yes` }],
    ["bare CR", { "X-Test": "a\rb" }],
    ["bare LF", { "X-Test": "a\nb" }],
    ["NUL", { "X-Test": "a\0b" }],
    ["tab", { "X-Test": "a\tb" }],
    ["other C0 control", { "X-Test": "a\x1fb" }],
    ["DEL", { "X-Test": "a\x7fb" }],
    ["duplicate names with different case", { Authorization: "first", authorization: "second" }],
    ["owned Host", { hOsT: "attacker.test" }],
    ["owned Connection", { Connection: "keep-alive" }],
    ["owned Accept-Encoding", { "Accept-Encoding": "gzip" }],
    ["owned Content-Length", { "content-length": "1" }],
    ["owned Transfer-Encoding", { "Transfer-Encoding": "chunked" }],
    ["owned Expect", { Expect: "100-continue" }],
    ["owned Upgrade", { Upgrade: "websocket" }],
    ["owned Trailer", { Trailer: "X-Test" }],
    ["owned proxy-connection", { "Proxy-Connection": "keep-alive" }],
  ] satisfies [string, Record<string, string>][]) (
    "rejects %s before connecting",
    async (_name, headers) => {
      const fixture = fakeSocket([bytes(fixedResponse())]);
      await expect(fetchUtf8Headers(TEST_URL, requestInit({ headers }), {
        connectImpl: fixture.connectImpl,
      })).rejects.toBeInstanceOf(Error);
      expect(fixture.connectSpy).not.toHaveBeenCalled();
    },
  );

  it("rejects non-HTTPS URLs before connecting", async () => {
    const fixture = fakeSocket([bytes(fixedResponse())]);
    await expect(fetchUtf8Headers("http://things.test/", requestInit(), {
      connectImpl: fixture.connectImpl,
    })).rejects.toBeInstanceOf(Error);
    expect(fixture.connectSpy).not.toHaveBeenCalled();
  });
});

describe("UTF-8 socket transport response", () => {
  it.each([1, 2, 7, 23])("parses fixed-length bodies with %s-byte fragments", async (size) => {
    const body = JSON.stringify({ note: "Frühstück 🔒" });
    const { response, fixture } = await fetchFixture(fragments(fixedResponse(body), size));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(body);
    expect(fixture.close).toHaveBeenCalledTimes(1);
  });

  it("parses HTTP/1.0 close-delimited bodies until EOF", async () => {
    const { response } = await fetchFixture(fragments("HTTP/1.0 200 OK\r\nX-Test: yes\r\n\r\nbody 🌍", 3));
    expect(await response.text()).toBe("body 🌍");
    expect(response.headers.get("x-test")).toBe("yes");
  });

  it("decodes fragmented chunked bodies with extensions and validated trailers", async () => {
    const raw = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: application/json\r\n\r\n"
      + "4;fixture=yes\r\n{\"n\"\r\n6\r\n:\"ö\"}\r\n0\r\nX-Checksum: synthetic\r\n\r\n";
    const { response } = await fetchFixture(fragments(raw, 1));
    expect(await response.text()).toBe('{"n":"ö"}');
    expect(response.headers.get("content-type")).toBe("application/json");
  });

  it("accepts bounded informational responses before the final response", async () => {
    const raw = "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 102 Processing\r\n\r\n"
      + "HTTP/1.1 103 Early Hints\r\nLink: </synthetic>; rel=preload\r\n\r\n"
      + fixedResponse("ok");
    const { response } = await fetchFixture(fragments(raw, 2));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
  });

  it("preserves status and Retry-After on rate-limited responses", async () => {
    const { response } = await fetchFixture(fixedResponse("slow down", "Retry-After: 17\r\n", "429 Too Many Requests"));
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("17");
    expect(await response.text()).toBe("");
  });

  it.each(["identity", "gzip"])("returns Retry-After before a stalled 429 body with %s encoding", async (encoding) => {
    const controller = new AbortController();
    const fixture = fakeSocket([
      bytes(`HTTP/1.1 429 Too Many Requests\r\nRetry-After: 600\r\nContent-Length: 1\r\nContent-Encoding: ${encoding}\r\n\r\n`),
    ], { keepReadableOpen: true });
    const pending = fetchUtf8Headers(TEST_URL, requestInit({ signal: controller.signal }), {
      connectImpl: fixture.connectImpl,
    });
    try {
      // The fixture exposes the next read, so this check needs no timer. A
      // transport waiting for an error body loses the status and retry floor.
      const result = await Promise.race([
        pending.then((response) => ({ response })),
        fixture.awaitingRead.then(() => ({ response: null })),
      ]);
      expect(result.response).not.toBeNull();
      expect(result.response?.status).toBe(429);
      expect(result.response?.headers.get("retry-after")).toBe("600");
      expect(result.response?.headers.get("content-length")).toBeNull();
      expect(result.response?.headers.get("content-encoding")).toBeNull();
      expect(await result.response?.text()).toBe("");
      expect(fixture.close).toHaveBeenCalledTimes(1);
    } finally {
      controller.abort();
      await pending.catch(() => undefined);
    }
  });

  it("allows identity content encoding and bodyless 204 responses", async () => {
    const { response } = await fetchFixture("HTTP/1.1 204 No Content\r\nContent-Encoding: identity\r\n\r\n");
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
  });

  it.each([
    ["HTTP/2 status line", "HTTP/2 200 OK\r\nContent-Length: 0\r\n\r\n"],
    ["status below 200", "HTTP/1.1 199 Strange\r\nContent-Length: 0\r\n\r\n"],
    ["status above 599", "HTTP/1.1 600 Strange\r\nContent-Length: 0\r\n\r\n"],
    ["nondecimal status", "HTTP/1.1 2x0 OK\r\nContent-Length: 0\r\n\r\n"],
    ["upgrade response", "HTTP/1.1 101 Switching Protocols\r\n\r\n"],
    ["unbounded informational responses", "HTTP/1.1 100 Continue\r\n\r\n".repeat(33) + fixedResponse()],
    ["LF header delimiters", "HTTP/1.1 200 OK\nContent-Length: 0\n\n"],
    ["truncated headers", "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n"],
    ["invalid response header token", fixedResponse("", "Bad Name: value\r\n")],
    ["folded response header", fixedResponse("", "X-Test: value\r\n continuation\r\n")],
    ["non-ASCII response header", fixedResponse("", "X-Test: Grüße\r\n")],
    ["response header control", fixedResponse("", "X-Test: a\x7fb\r\n")],
    ["duplicate matching Content-Length", "HTTP/1.1 200 OK\r\nContent-Length: 2\r\ncontent-length: 2\r\n\r\n{}"],
    ["duplicate Content-Length on an error response", "HTTP/1.1 429 Too Many Requests\r\nContent-Length: 2\r\nContent-Length: 2\r\n\r\n"],
    ["conflicting Content-Length", "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nContent-Length: 3\r\n\r\n{}"],
    ["comma Content-Length", "HTTP/1.1 200 OK\r\nContent-Length: 2, 2\r\n\r\n{}"],
    ["negative Content-Length", "HTTP/1.1 200 OK\r\nContent-Length: -1\r\n\r\n"],
    ["unsafe Content-Length integer", "HTTP/1.1 200 OK\r\nContent-Length: 9007199254740993\r\n\r\n"],
    ["Content-Length with Transfer-Encoding", "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n"],
    ["conflicting framing on an error response", "HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nTransfer-Encoding: chunked\r\n\r\n"],
    ["unsupported transfer coding", "HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip\r\n\r\n"],
    ["stacked transfer codings", "HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip, chunked\r\n\r\n0\r\n\r\n"],
    ["duplicate Transfer-Encoding", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n"],
    ["compressed content", fixedResponse("", "Content-Encoding: gzip\r\n")],
    ["truncated fixed body", "HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\n{}"],
    ["extra buffered fixed body", "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}extra"],
    ["malformed chunk size", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nG\r\nx\r\n0\r\n\r\n"],
    ["negative chunk size", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n-1\r\nx\r\n0\r\n\r\n"],
    ["truncated chunk data", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nx"],
    ["missing chunk data CRLF", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1\r\nxXX0\r\n\r\n"],
    ["missing final chunk", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1\r\nx\r\n"],
    ["truncated trailers", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\nX-Test: value\r\n"],
    ["invalid trailer token", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\nBad Name: value\r\n\r\n"],
    ["non-ASCII trailer", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\nX-Test: Grüße\r\n\r\n"],
    ["framing trailer", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\nContent-Length: 3\r\n\r\n"],
    ["extra buffered chunked bytes", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nextra"],
    ["204 declared body", "HTTP/1.1 204 No Content\r\nContent-Length: 1\r\n\r\nx"],
    ["204 buffered body", "HTTP/1.1 204 No Content\r\n\r\nx"],
  ])("rejects %s and closes its socket", async (_name, raw) => {
    const fixture = fakeSocket([bytes(raw)]);
    await expect(fetchUtf8Headers(TEST_URL, requestInit(), {
      connectImpl: fixture.connectImpl,
    })).rejects.toBeInstanceOf(Error);
    expect(fixture.close).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["header line", `HTTP/1.1 200 OK\r\nX-Test: ${"x".repeat(8 * 1024)}\r\n\r\n`],
    ["header block", `HTTP/1.1 200 OK\r\n${Array.from({ length: 40 }, (_, index) => `X-${index}: ${"x".repeat(1024)}\r\n`).join("")}\r\n`],
    ["chunk line", `HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0;${"x".repeat(8 * 1024)}\r\n\r\n`],
    ["trailers", `HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n${Array.from({ length: 40 }, (_, index) => `X-${index}: ${"x".repeat(1024)}\r\n`).join("")}\r\n`],
  ])("rejects an oversized %s", async (_name, raw) => {
    const fixture = fakeSocket(fragments(raw, 997));
    await expect(fetchUtf8Headers(TEST_URL, requestInit(), {
      connectImpl: fixture.connectImpl,
    })).rejects.toBeInstanceOf(Error);
    expect(fixture.close).toHaveBeenCalledTimes(1);
  });

  it.each(["content-length", "chunked", "EOF"])("bounds the %s response body to 16 MiB", async (framing) => {
    const body = new Uint8Array(16 * 1024 * 1024 + 1).fill(120);
    const raw = framing === "content-length"
      ? [bytes(`HTTP/1.1 200 OK\r\nContent-Length: ${body.byteLength}\r\n\r\n`), body]
      : framing === "chunked"
        ? [bytes(`HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${body.byteLength.toString(16)}\r\n`), body, bytes("\r\n0\r\n\r\n")]
        : [bytes("HTTP/1.1 200 OK\r\n\r\n"), body];
    const fixture = fakeSocket(raw);
    await expect(fetchUtf8Headers(TEST_URL, requestInit(), {
      connectImpl: fixture.connectImpl,
    })).rejects.toBeInstanceOf(Error);
    expect(fixture.close).toHaveBeenCalledTimes(1);
  });

  it("allows an exactly 16 MiB body with separately bounded HTTP overhead", async () => {
    const body = new Uint8Array(16 * 1024 * 1024).fill(120);
    const { response, fixture } = await fetchFixture([
      bytes(`HTTP/1.1 200 OK\r\nContent-Length: ${body.byteLength}\r\n\r\n`), body,
    ]);
    const received = new Uint8Array(await response.arrayBuffer());
    expect(received.byteLength).toBe(body.byteLength);
    expect(received[0]).toBe(120);
    expect(received[received.byteLength - 1]).toBe(120);
    expect(fixture.close).toHaveBeenCalledTimes(1);
  });

  it("bounds excessive wire overhead from otherwise valid chunk extensions", async () => {
    const chunk = bytes(`1;${"x".repeat(8180)}\r\nx\r\n`);
    const fixture = fakeSocket([
      bytes("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n"),
      ...Array.from({ length: 2_200 }, () => chunk),
      bytes("0\r\n\r\n"),
    ]);
    await expect(fetchUtf8Headers(TEST_URL, requestInit(), {
      connectImpl: fixture.connectImpl,
    })).rejects.toMatchObject({ code: "transport_response_limit" });
    expect(fixture.close).toHaveBeenCalledTimes(1);
  });

  it("keeps the writer open until the response has completed", async () => {
    const fixture = fakeSocket([bytes("HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\n")], {
      keepReadableOpen: true,
    });
    const pending = fetchUtf8Headers(TEST_URL, requestInit(), { connectImpl: fixture.connectImpl });
    await fixture.awaitingRead;
    expect(fixture.writableClose).not.toHaveBeenCalled();
    expect(fixture.close).not.toHaveBeenCalled();
    fixture.enqueue(bytes("done"));
    expect(await (await pending).text()).toBe("done");
    expect(fixture.close).toHaveBeenCalledTimes(1);
  });

  it("bounds socket-read fragments even below the byte limit", async () => {
    const fixture = fakeSocket(fragments(fixedResponse("x".repeat(8_193)), 1));
    await expect(fetchUtf8Headers(TEST_URL, requestInit(), {
      connectImpl: fixture.connectImpl,
    })).rejects.toMatchObject({ code: "transport_response_fragment_limit" });
    expect(fixture.close).toHaveBeenCalledTimes(1);
  });

  it("bounds HTTP chunk frames even when received in one socket read", async () => {
    const raw = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n"
      + "1\r\nx\r\n".repeat(8_193) + "0\r\n\r\n";
    const fixture = fakeSocket([bytes(raw)]);
    await expect(fetchUtf8Headers(TEST_URL, requestInit(), {
      connectImpl: fixture.connectImpl,
    })).rejects.toMatchObject({ code: "transport_response_fragment_limit" });
    expect(fixture.close).toHaveBeenCalledTimes(1);
  });
});

describe("UTF-8 socket transport cleanup", () => {
  it("returns AbortError without connecting when already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error(`Synthetic reason ${SYNTHETIC_PASSWORD}`));
    const fixture = fakeSocket([bytes(fixedResponse())]);
    await expect(fetchUtf8Headers(TEST_URL, requestInit({ signal: controller.signal }), {
      connectImpl: fixture.connectImpl,
    })).rejects.toMatchObject({ name: "AbortError", message: expect.not.stringContaining(SYNTHETIC_PASSWORD) });
    expect(fixture.connectSpy).not.toHaveBeenCalled();
  });

  it("closes a socket when the connector synchronously triggers abort", async () => {
    const controller = new AbortController();
    const fixture = fakeSocket([bytes(fixedResponse())], { rejectClosedOnClose: true });
    const connectImpl = vi.fn(() => {
      controller.abort();
      return fixture.socket;
    }) as Connect;
    const pending = fetchUtf8Headers(TEST_URL, requestInit({ signal: controller.signal }), { connectImpl });
    await expect(pending).rejects.toBeInstanceOf(DOMException);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(fixture.close).toHaveBeenCalledTimes(1);
    expect(fixture.writes).toHaveLength(0);
  });

  it.each(["opening", "writing", "reading"])("aborts while %s and closes the socket", async (phase) => {
    const controller = new AbortController();
    const opened = deferred<unknown>();
    const writeGate = deferred<void>();
    const fixture = fakeSocket([], {
      ...(phase === "opening" ? { opened: opened.promise } : {}),
      ...(phase === "writing" ? { writeGate } : {}),
      keepReadableOpen: true,
      rejectClosedOnClose: true,
    });
    const pending = fetchUtf8Headers(TEST_URL, requestInit({ signal: controller.signal }), {
      connectImpl: fixture.connectImpl,
    });
    const rejection = expect(pending).rejects.toMatchObject({
      name: "AbortError", message: expect.not.stringContaining(SYNTHETIC_PASSWORD),
    });
    await (phase === "opening" ? fixture.connected : phase === "writing" ? fixture.writeStarted : fixture.awaitingRead);
    controller.abort(new Error(`Synthetic reason ${SYNTHETIC_PASSWORD}`));
    await rejection;
    expect(fixture.close).toHaveBeenCalledTimes(1);
    expect(fixture.writableClose).not.toHaveBeenCalled();
    opened.resolve({ localAddress: null, remoteAddress: null });
  });

  it.each(["connect", "opened", "write", "read", "response"])("does not expose synthetic secrets from a %s failure", async (phase) => {
    const failure = new Error(`Synthetic transport failure: ${SYNTHETIC_PASSWORD}`);
    const opened = deferred<unknown>();
    const fixture = fakeSocket(
      [bytes(phase === "response" ? fixedResponse("", `X-Secret: ${SYNTHETIC_PASSWORD}\r\n`) : fixedResponse())],
      {
        ...(phase === "opened" ? { opened: opened.promise } : {}),
        ...(phase === "write" ? { writeError: failure } : {}),
        ...(phase === "read" ? { readError: failure } : {}),
        rejectClosedOnClose: true,
      },
    );
    const connectImpl = phase === "connect"
      ? vi.fn(() => { throw failure; }) as Connect
      : fixture.connectImpl;
    const logs = ["log", "info", "debug", "warn", "error"].map((method) =>
      vi.spyOn(console, method as "log" | "info" | "debug" | "warn" | "error"),
    );
    try {
      const pending = fetchUtf8Headers(TEST_URL, requestInit(), { connectImpl });
      const rejection = expect(pending).rejects.toMatchObject({
        message: expect.not.stringContaining(SYNTHETIC_PASSWORD),
      });
      if (phase === "opened") {
        await fixture.connected;
        opened.reject(failure);
      }
      await rejection;
      for (const log of logs) expect(log).not.toHaveBeenCalled();
      if (phase !== "connect") expect(fixture.close).toHaveBeenCalledTimes(1);
    } finally {
      for (const log of logs) log.mockRestore();
    }
  });
});
