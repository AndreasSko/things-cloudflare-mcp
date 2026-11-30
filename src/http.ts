export function jsonResponse(
  data: unknown,
  init: ResponseInit = {},
): Response {
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json; charset=utf-8");

  return new Response(JSON.stringify(data), {
    ...init,
    headers,
  });
}

export function attachRequestId(response: Response, requestId: string): Response {
  const headers = new Headers(response.headers);
  headers.set("x-request-id", requestId);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function notFound(): Response {
  return jsonResponse({ error: "not_found" }, { status: 404 });
}

export function unauthorized(): Response {
  return jsonResponse({ error: "unauthorized" }, { status: 401 });
}

export function forbidden(): Response {
  return jsonResponse({ error: "forbidden" }, { status: 403 });
}

export function badRequest(error: string): Response {
  return jsonResponse({ error }, { status: 400 });
}

export function isAuthorized(request: Request, token: string | undefined): boolean {
  if (!token) {
    return false;
  }

  const authorization = request.headers.get("authorization");
  if (!authorization?.startsWith("Bearer ")) {
    return false;
  }

  return constantTimeEqual(authorization.slice("Bearer ".length), token);
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBytes = new TextEncoder().encode(left);
  const rightBytes = new TextEncoder().encode(right);
  const maxLength = Math.max(leftBytes.length, rightBytes.length);
  let diff = leftBytes.length ^ rightBytes.length;

  for (let index = 0; index < maxLength; index += 1) {
    diff |= (leftBytes[index] ?? 0) ^ (rightBytes[index] ?? 0);
  }

  return diff === 0;
}

export function requestIdFor(request: Request): string {
  const existing = request.headers.get("x-request-id");
  if (existing && /^[a-zA-Z0-9._:-]{1,128}$/.test(existing)) {
    return existing;
  }

  return crypto.randomUUID();
}

export async function withSafeRequestLogging(
  request: Request,
  route: string,
  handler: (requestId: string) => Promise<Response> | Response,
): Promise<Response> {
  const requestId = requestIdFor(request);
  const startedAt = Date.now();
  let response: Response;

  try {
    response = await handler(requestId);
  } catch (error) {
    console.error({
      event: "request",
      requestId,
      route,
      tool: null,
      status: 500,
      durationMs: Date.now() - startedAt,
      counts: requestCounts(request),
      error: error instanceof Error ? error.name : "unknown",
    });
    throw error;
  }

  response = attachRequestId(response, requestId);
  console.info({
    event: "request",
    requestId,
    route,
    tool: null,
    status: response.status,
    durationMs: Date.now() - startedAt,
    counts: requestCounts(request),
  });

  return response;
}

function requestCounts(request: Request): { requestContentLength: number | null } {
  const contentLength = request.headers.get("content-length");
  if (contentLength === null) {
    return { requestContentLength: null };
  }

  const parsedLength = Number.parseInt(contentLength, 10);
  return {
    requestContentLength: Number.isFinite(parsedLength) ? parsedLength : null,
  };
}
