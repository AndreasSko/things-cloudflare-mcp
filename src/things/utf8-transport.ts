import type { connect as socketConnect } from "cloudflare:sockets";

export type Utf8SocketConnector = typeof socketConnect;
export interface Utf8FetchInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
}

const MAX_BODY = 16 * 1024 * 1024;
const MAX_HEADERS = 32 * 1024;
const MAX_LINE = 8 * 1024;
const MAX_WIRE = MAX_BODY + 2 * MAX_HEADERS + 1024 * 1024;
const MAX_FRAGMENTS = 8_192;
const TOKEN = /^[!#$%&'*+\-.^_\x60|~0-9A-Za-z]+$/;
const CONTROL = /[\x00-\x1f\x7f]/;
const OWNED = new Set(["host", "connection", "accept-encoding", "content-length",
  "transfer-encoding", "expect", "upgrade", "trailer", "proxy-connection"]);
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

/** Messages deliberately contain codes only, never URLs, headers or peer errors. */
export class Utf8TransportError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "Utf8TransportError";
  }
}

function fail(code: string): never { throw new Utf8TransportError(code); }
function aborted(): DOMException { return new DOMException("The operation was aborted", "AbortError"); }
function wellFormed(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
  }
  return true;
}

function requestBytes(address: string, init: Utf8FetchInit): { url: URL; bytes: Uint8Array } {
  if (typeof address !== "string" || /[\x00-\x20\x7f]/.test(address)) fail("invalid_transport_url");
  let url: URL;
  try { url = new URL(address); } catch { fail("invalid_transport_url"); }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.hash) {
    fail("invalid_transport_url");
  }
  if (typeof init.method !== "string" || !TOKEN.test(init.method)
    || !init.headers || typeof init.headers !== "object" || Array.isArray(init.headers)
    || init.body !== undefined && (typeof init.body !== "string" || !wellFormed(init.body))) {
    fail("invalid_transport_request");
  }
  const lines = [
    init.method + " " + url.pathname + url.search + " HTTP/1.1",
    "Host: " + url.host,
    "Connection: close",
    "Accept-Encoding: identity",
  ];
  const names = new Set<string>();
  for (const [name, value] of Object.entries(init.headers)) {
    const lower = name.toLowerCase();
    if (!TOKEN.test(name) || typeof value !== "string" || CONTROL.test(value)
      || !wellFormed(value) || OWNED.has(lower) || names.has(lower)) {
      fail("invalid_transport_header");
    }
    names.add(lower);
    lines.push(name + ": " + value);
  }
  const body = init.body === undefined ? new Uint8Array() : ENCODER.encode(init.body);
  if (body.byteLength > MAX_BODY) fail("transport_request_too_large");
  if (init.body !== undefined) lines.push("Content-Length: " + body.byteLength);
  if (lines.some(line => ENCODER.encode(line).byteLength + 2 > MAX_LINE)) {
    fail("transport_request_header_limit");
  }
  const header = ENCODER.encode(lines.join("\r\n") + "\r\n\r\n");
  if (header.byteLength > MAX_HEADERS) fail("transport_request_header_limit");
  const bytes = new Uint8Array(header.byteLength + body.byteLength);
  bytes.set(header); bytes.set(body, header.byteLength);
  return { url, bytes };
}

/**
 * A single HTTPS exchange over the supported Workers TLS socket API.
 * No request Headers object is constructed: UTF-8 auth bytes cannot enter
 * workerd's non-ASCII header warning. Redirects/retries belong to the caller.
 */
export async function fetchUtf8Headers(
  address: string,
  init: Utf8FetchInit,
  options: { connectImpl?: Utf8SocketConnector } = {},
): Promise<Response> {
  if (init.signal.aborted) throw aborted();
  const { url, bytes } = requestBytes(address, init);
  let socket: Socket | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
  let closeStarted = false;
  const close = () => {
    if (!socket || closeStarted) return;
    closeStarted = true;
    try { void socket.close().catch(() => undefined); } catch { /* No peer details. */ }
  };
  let rejectAbort!: (reason: DOMException) => void;
  const abortPromise = new Promise<never>((_, reject) => { rejectAbort = reject; });
  // A connector can synchronously trigger abort before the first race starts.
  void abortPromise.catch(() => undefined);
  const onAbort = () => { close(); rejectAbort(aborted()); };
  init.signal.addEventListener("abort", onAbort, { once: true });
  const race = <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, abortPromise]);
  try {
    let connect = options.connectImpl;
    if (!connect) {
      // Keep offline Node replay bundles from resolving a Workers-only builtin.
      const moduleName = "cloudflare:sockets";
      connect = (await race(import(/* @vite-ignore */ moduleName))).connect as Utf8SocketConnector;
    }
    if (init.signal.aborted) throw aborted();
    socket = connect({ hostname: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || 443) },
      { secureTransport: "on", allowHalfOpen: false });
    void socket.opened.catch(() => undefined);
    void socket.closed.catch(() => undefined);
    if (init.signal.aborted) { onAbort(); throw aborted(); }
    await race(socket.opened);
    reader = socket.readable.getReader();
    writer = socket.writable.getWriter();
    await race(writer.write(bytes));
    // Closing the writer can also terminate the readable side. Keep it open
    // until the bounded response is complete; Content-Length delimits POSTs.
    const response = await readResponse(new BufferedSocketReader(reader, race), init.method);
    if (init.signal.aborted) throw aborted();
    return response;
  } catch (error) {
    if (init.signal.aborted) throw aborted();
    if (error instanceof Utf8TransportError) throw error;
    throw new Utf8TransportError("utf8_transport_failed");
  } finally {
    init.signal.removeEventListener("abort", onAbort);
    close();
    try { void reader?.cancel().catch(() => undefined); } catch { /* Already closed. */ }
    try { reader?.releaseLock(); } catch { /* A cancelled read may still settle. */ }
    try { writer?.releaseLock(); } catch { /* A cancelled write may still settle. */ }
  }
}

class BufferedSocketReader {
  private buffer: Uint8Array = new Uint8Array();
  private offset = 0;
  private received = 0;
  private fragments = 0;
  private eof = false;
  constructor(
    private readonly reader: ReadableStreamDefaultReader<Uint8Array>,
    private readonly race: <T>(promise: Promise<T>) => Promise<T>,
  ) {}
  get buffered(): boolean { return this.offset < this.buffer.length; }
  private async fill(): Promise<boolean> {
    if (this.buffered) return true;
    if (this.eof) return false;
    for (let empty = 0; empty < 1024; empty++) {
      const next = await this.race(this.reader.read());
      if (next.done) { this.eof = true; return false; }
      if (!(next.value instanceof Uint8Array)) fail("invalid_transport_stream");
      if (++this.fragments > MAX_FRAGMENTS) fail("transport_response_fragment_limit");
      this.received += next.value.byteLength;
      if (this.received > MAX_WIRE) fail("transport_response_limit");
      this.buffer = next.value; this.offset = 0;
      if (this.buffered) return true;
    }
    fail("invalid_transport_stream");
  }
  async line(): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    let total = 0;
    while (await this.fill()) {
      const newline = this.buffer.indexOf(10, this.offset);
      const end = newline === -1 ? this.buffer.length : newline + 1;
      const part = this.buffer.subarray(this.offset, end);
      this.offset = end; total += part.byteLength;
      if (total > MAX_LINE) fail("transport_response_line_limit");
      parts.push(part);
      if (newline !== -1) {
        const bytes = join(parts, total);
        if (bytes.length < 2 || bytes[bytes.length - 2] !== 13) fail("invalid_transport_line");
        return bytes.subarray(0, bytes.length - 2);
      }
    }
    fail("truncated_transport_response");
  }
  async exact(length: number): Promise<Uint8Array> {
    const result = new Uint8Array(length);
    let offset = 0;
    await this.transfer(length, part => { result.set(part, offset); offset += part.length; });
    return result;
  }
  async transfer(length: number, consume: (part: Uint8Array) => void): Promise<void> {
    let total = 0;
    while (total < length && await this.fill()) {
      const size = Math.min(length - total, this.buffer.length - this.offset);
      consume(this.buffer.subarray(this.offset, this.offset + size));
      this.offset += size; total += size;
    }
    if (total !== length) fail("truncated_transport_response");
  }
  async untilClose(): Promise<Uint8Array> {
    const body = new BodyAccumulator();
    while (await this.fill()) {
      const part = this.buffer.subarray(this.offset);
      this.offset = this.buffer.length;
      body.append(part);
    }
    return body.finish();
  }
}

/** Retain fixed blocks, never one allocation/object per peer fragment. */
class BodyAccumulator {
  private readonly blocks: Uint8Array[] = [];
  length = 0;
  append(bytes: Uint8Array): void {
    if (bytes.length > MAX_BODY - this.length) fail("transport_response_body_limit");
    const blockSize = 64 * 1024;
    for (let offset = 0; offset < bytes.length;) {
      const index = Math.floor(this.length / blockSize);
      const position = this.length % blockSize;
      if (index === this.blocks.length) this.blocks.push(new Uint8Array(blockSize));
      const count = Math.min(bytes.length - offset, blockSize - position);
      this.blocks[index]!.set(bytes.subarray(offset, offset + count), position);
      offset += count; this.length += count;
    }
  }
  finish(): Uint8Array {
    const result = new Uint8Array(this.length);
    let offset = 0;
    for (const block of this.blocks) {
      const count = Math.min(block.length, this.length - offset);
      result.set(block.subarray(0, count), offset); offset += count;
    }
    return result;
  }
}

function join(parts: Uint8Array[], size: number): Uint8Array {
  const result = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.length; }
  return result;
}

function ascii(bytes: Uint8Array, allowTab = false): string {
  for (const value of bytes) {
    if (value > 126 || value < 32 && !(allowTab && value === 9)) fail("invalid_transport_response_header");
  }
  return DECODER.decode(bytes);
}

type HeaderValues = Map<string, string[]>;
function addHeader(headers: HeaderValues, line: Uint8Array): void {
  const text = ascii(line, true);
  const colon = text.indexOf(":");
  const name = text.slice(0, colon).toLowerCase();
  if (colon < 1 || !TOKEN.test(name)) fail("invalid_transport_response_header");
  const value = text.slice(colon + 1).replace(/^[ \t]+|[ \t]+$/g, "");
  const prior = headers.get(name) ?? [];
  prior.push(value); headers.set(name, prior);
}

function framing(headers: HeaderValues, consumesBody = true): { length?: number; chunked: boolean } {
  const lengths = headers.get("content-length");
  const transfers = headers.get("transfer-encoding");
  const encodings = headers.get("content-encoding");
  if (lengths && transfers) fail("conflicting_transport_framing");
  if (consumesBody && encodings && (encodings.length !== 1 || encodings[0]!.toLowerCase() !== "identity")) {
    fail("unsupported_transport_encoding");
  }
  if (transfers && (transfers.length !== 1 || transfers[0]!.toLowerCase() !== "chunked")) {
    fail("unsupported_transport_framing");
  }
  if (lengths) {
    if (lengths.length !== 1 || !/^[0-9]+$/.test(lengths[0]!)) fail("conflicting_transport_framing");
    const length = Number(lengths[0]);
    if (!Number.isSafeInteger(length)) fail("invalid_transport_content_length");
    return { length, chunked: false };
  }
  return { chunked: transfers !== undefined };
}

async function readResponse(reader: BufferedSocketReader, method: string): Promise<Response> {
  let headerBytes = 0;
  const headerLine = async () => {
    const bytes = await reader.line();
    headerBytes += bytes.byteLength + 2;
    if (headerBytes > MAX_HEADERS) fail("transport_response_header_limit");
    return bytes;
  };
  let status = 0;
  let headers: HeaderValues = new Map();
  for (let interim = 0; interim <= 8; interim++) {
    const statusLine = ascii(await headerLine());
    const match = /^HTTP\/1\.[01] ([1-5][0-9]{2}) [\x20-\x7e]*$/.exec(statusLine);
    if (!match) fail("invalid_transport_status");
    status = Number(match[1]);
    headers = new Map();
    while (true) {
      const line = await headerLine();
      if (line.length === 0) break;
      addHeader(headers, line);
    }
    if (status >= 200) break;
    if (![100, 102, 103].includes(status) || interim === 8) fail("unsupported_transport_status");
    const interimFrame = framing(headers);
    if (interimFrame.chunked || (interimFrame.length ?? 0) !== 0) fail("invalid_transport_framing");
  }
  const frame = framing(headers, status < 300);
  // Things never consumes error bodies. Return their metadata before a stalled
  // body can turn a known 429/Retry-After into an unqualified timeout.
  if (status >= 300) return makeResponse(status, null, headers, true);
  const noBody = method === "HEAD" || [204, 205, 304].includes(status);
  let body: Uint8Array | null = null;
  if (noBody) {
    if ([204, 205].includes(status) && (frame.chunked || (frame.length ?? 0) !== 0)) {
      fail("invalid_transport_framing");
    }
  } else if (frame.chunked) {
    const accumulator = new BodyAccumulator();
    let chunks = 0;
    while (true) {
      const line = ascii(await reader.line());
      const match = /^([0-9a-fA-F]+)(?:;[\x20-\x7e]+)?$/.exec(line);
      if (!match) fail("invalid_transport_chunk");
      const size = Number.parseInt(match[1]!, 16);
      if (!Number.isSafeInteger(size) || size > MAX_BODY - accumulator.length) fail("transport_response_body_limit");
      if (size === 0) break;
      if (++chunks > MAX_FRAGMENTS) fail("transport_response_fragment_limit");
      await reader.transfer(size, part => accumulator.append(part));
      const end = await reader.exact(2);
      if (end[0] !== 13 || end[1] !== 10) fail("invalid_transport_chunk");
    }
    while (true) {
      const line = await headerLine();
      if (line.length === 0) break;
      const trailer: HeaderValues = new Map(); addHeader(trailer, line);
      if ([...trailer.keys()].some(name => OWNED.has(name) || name === "content-encoding"
        || name === "authorization")) fail("invalid_transport_trailer");
    }
    body = accumulator.finish();
  } else if (frame.length !== undefined) {
    if (frame.length > MAX_BODY) fail("transport_response_body_limit");
    body = await reader.exact(frame.length);
  } else {
    body = await reader.untilClose();
  }
  if (reader.buffered) fail("unexpected_transport_response_bytes");
  return makeResponse(status, body, headers);
}

function makeResponse(status: number, body: Uint8Array | null, headers: HeaderValues, omitBody = false): Response {
  const safeHeaders = new Headers();
  for (const [name, values] of headers) {
    if (name === "transfer-encoding" || name === "trailer" || omitBody
      && (name === "content-length" || name === "content-encoding")) continue;
    for (const value of values) safeHeaders.append(name, value);
  }
  return new Response(body, { status, headers: safeHeaders });
}
