import {
  AuthorizationError,
  CimdFetchError,
  OAuthProvider,
  type AuthRequest,
  type ClientInfo,
  type OAuthHelpers,
  type OAuthResourceContext,
  type ResumedUpstream,
} from "@cloudflare/workers-oauth-provider";
import type { WorkerEnv } from "./env";
import { handleMcp, oauthWritesEnabled } from "./mcp";

const READ_SCOPE = "mcp:read";
const WRITE_SCOPE = "mcp:write";
const GITHUB_AUTHORIZE = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN = "https://github.com/login/oauth/access_token";
const GITHUB_USER = "https://api.github.com/user";
const AUTHORIZATION_RATE_LIMIT_KEY = "things-oauth-authorization";

type GitHubProps = { githubUserId: string };

function oauthApi(env: WorkerEnv): OAuthHelpers {
  return (env as WorkerEnv & { OAUTH_PROVIDER: OAuthHelpers }).OAUTH_PROVIDER;
}

function publicUrl(env: WorkerEnv): URL {
  const url = new URL(env.MCP_PUBLIC_URL ?? "");
  if (url.protocol !== "https:" || url.pathname !== "/mcp" || url.search || url.hash) {
    throw new Error("MCP_PUBLIC_URL must be an HTTPS /mcp URL");
  }
  return url;
}

function callbackUrl(env: WorkerEnv): string {
  return new URL("/oauth/callback", publicUrl(env)).href;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

function consentPage(client: ClientInfo, request: AuthRequest, handle: string): string {
  const editing = request.scope.includes(WRITE_SCOPE);
  const redirectHost = new URL(request.redirectUri).hostname;
  const clientDomain = client.clientId.startsWith("https://")
    ? `Published by <strong>${escapeHtml(new URL(client.clientId).hostname)}</strong>.`
    : "This app registered itself; its name is not verified.";
  const localWarning = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/.test(redirectHost)
    ? "<p><strong>This sends access to an app on your computer.</strong></p>"
    : "";

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorize Things MCP</title></head><body>
<h1>Allow ${escapeHtml(client.clientName ?? client.clientId)} to ${editing ? "read and edit" : "read"} Things?</h1>
<p>${clientDomain} Access will be sent to <strong>${escapeHtml(redirectHost)}</strong>.</p>
${localWarning}
<p>Requested permission: read your Things tasks, notes, projects, Areas, tags, checklists, repeating templates, and sync status.${editing ? " Create and rename tasks, replace task notes or append text, edit direct tags and checklists, change schedules, reminders and deadlines, move tasks, complete, cancel or reopen tasks, and move tasks to recoverable Trash or restore them throughout your account. Create and edit Projects and headings, and manage supported repeating rules and occurrences. Removing a checklist item permanently removes that item." : " This connection cannot edit tasks."}</p>
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${escapeHtml(handle)}">
<button type="submit" name="decision" value="approve">Continue with GitHub</button>
<button type="submit" name="decision" value="deny">Deny</button>
</form></body></html>`;
}

function supportedScopes(env: WorkerEnv): string[] {
  return oauthWritesEnabled(env) ? [READ_SCOPE, WRITE_SCOPE] : [READ_SCOPE];
}

function allowedScopes(scope: readonly string[], env: WorkerEnv): boolean {
  const supported = supportedScopes(env);
  return scope.includes(READ_SCOPE) && scope.every((value) => supported.includes(value));
}

const DEFAULT_ALLOWED_CLIENT_HOSTS = ["chatgpt.com", "claude.ai"];

function allowedClientHosts(env: WorkerEnv): string[] {
  const configured = env.OAUTH_ALLOWED_CLIENT_HOSTS;
  const hosts = (configured && configured.trim().length > 0 ? configured.split(",") : DEFAULT_ALLOWED_CLIENT_HOSTS)
    .map((host) => host.trim().toLowerCase()).filter((host) => host.length > 0);
  return hosts;
}

// The client_id is the HTTPS URL of the connector's Client ID Metadata
// Document (ChatGPT and Claude both use one). Accept it only when its host is
// in the configured allowlist; the OAuth provider then fetches that document
// and validates the redirect URI against it.
function isAllowedClient(clientId: string, env: WorkerEnv): boolean {
  try {
    const url = new URL(clientId);
    return url.protocol === "https:" && allowedClientHosts(env).includes(url.hostname.toLowerCase()) &&
      url.pathname.length > 1 && !url.search && !url.hash;
  } catch {
    return false;
  }
}

function authorizationError(error: unknown): Response | null {
  if (error instanceof AuthorizationError) {
    if (error.redirectUri) {
      const redirect = new URL(error.redirectUri);
      redirect.searchParams.set("error", error.code);
      redirect.searchParams.set("error_description", error.description);
      if (error.state) redirect.searchParams.set("state", error.state);
      if (error.issuer) redirect.searchParams.set("iss", error.issuer);
      return Response.redirect(redirect.href, 302);
    }
    return new Response(error.description, { status: 400 });
  }
  if (error instanceof CimdFetchError) {
    return new Response("This OAuth client could not be verified.", { status: 400 });
  }
  return null;
}

function denyRedirect(request: AuthRequest, headers: Headers): Response {
  const redirect = new URL(request.redirectUri);
  redirect.searchParams.set("error", "access_denied");
  redirect.searchParams.set("state", request.state);
  if (request.issuer) redirect.searchParams.set("iss", request.issuer);
  headers.set("Location", redirect.href);
  return new Response(null, { status: 302, headers });
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function githubChallenge(verifier: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(hash));
}

async function authorize(request: Request, env: WorkerEnv): Promise<Response> {
  const oauth = oauthApi(env);
  try {
    if (request.method === "GET") {
      // Parsing a URL-form client ID can fetch its metadata document. Reject
      // unapproved clients before the provider performs that outbound lookup.
      const clientId = new URL(request.url).searchParams.get("client_id");
      if (clientId === null || !isAllowedClient(clientId, env)) {
        return new Response("This client is not allowed", { status: 403 });
      }
    }
    if (request.method !== "GET" && request.method !== "POST") {
      return new Response(null, { status: 405 });
    }
    // The binding reduces bursts without adding KV writes. Its counters are
    // local and permissive; this is not an account-wide daily quota guarantee.
    if (env.OAUTH_RATE_LIMITER) {
      const result = await env.OAUTH_RATE_LIMITER.limit({ key: AUTHORIZATION_RATE_LIMIT_KEY });
      if (!result.success) {
        return new Response("Authorization attempts are temporarily limited; try again shortly.", {
          status: 429, headers: { "Retry-After": "60", "Cache-Control": "no-store" },
        });
      }
    }
    if (request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      // A client omitting scopes gets read access only. Broader permissions
      // must be explicitly requested and shown before browser-bound consent.
      if (authRequest.scope.length === 0) authRequest.scope = [READ_SCOPE];
      if (!allowedScopes(authRequest.scope, env)) {
        throw new AuthorizationError("invalid_scope", {
          description: "Request read access and only permissions this server supports.",
          redirectUri: authRequest.redirectUri,
          state: authRequest.state,
        });
      }
      if (!isAllowedClient(authRequest.clientId, env)) {
        return new Response("This client is not allowed", { status: 403 });
      }
      const client = await oauth.lookupClient(authRequest.clientId);
      if (!client) return new Response("Unknown OAuth client", { status: 400 });
      const consent = await oauth.beginConsent(authRequest);
      consent.headers.set("Content-Type", "text/html; charset=utf-8");
      return new Response(consentPage(client, authRequest, consent.handle), {
        headers: consent.headers,
      });
    }
    const form = await request.formData();
    const handle = form.get("handle");
    if (typeof handle !== "string") return new Response("Invalid consent form", { status: 400 });
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const approved = await oauth.approveConsent(request, handle);
    if (!allowedScopes(approved.request.scope, env)) return denyRedirect(approved.request, approved.headers);
    const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
    const upstream = await oauth.beginUpstream(approved.request, {
      data: { verifier },
      headers: approved.headers,
    });
    const githubUrl = new URL(GITHUB_AUTHORIZE);
    githubUrl.searchParams.set("client_id", env.GITHUB_CLIENT_ID!);
    githubUrl.searchParams.set("redirect_uri", callbackUrl(env));
    githubUrl.searchParams.set("state", upstream.state);
    githubUrl.searchParams.set("code_challenge", await githubChallenge(verifier));
    githubUrl.searchParams.set("code_challenge_method", "S256");
    upstream.headers.set("Location", githubUrl.href);
    return new Response(null, { status: 302, headers: upstream.headers });
  } catch (error) {
    const response = authorizationError(error);
    if (response) return response;
    throw error;
  }
}

async function githubUserId(code: string, verifier: string, env: WorkerEnv): Promise<string> {
  const tokenResponse = await fetch(GITHUB_TOKEN, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID!,
      client_secret: env.GITHUB_CLIENT_SECRET!,
      code,
      redirect_uri: callbackUrl(env),
      code_verifier: verifier,
    }),
  });
  if (!tokenResponse.ok) throw new Error("GitHub token exchange failed");
  const token: unknown = await tokenResponse.json();
  if (!token || typeof token !== "object" || !("access_token" in token) ||
      typeof token.access_token !== "string") {
    throw new Error("GitHub did not issue an access token");
  }
  const userResponse = await fetch(GITHUB_USER, {
    headers: {
      Authorization: `Bearer ${token.access_token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "things-cloudflare-mcp",
    },
  });
  if (!userResponse.ok) throw new Error("GitHub identity lookup failed");
  const user: unknown = await userResponse.json();
  if (!user || typeof user !== "object" || !("id" in user) ||
      typeof user.id !== "number" || !Number.isSafeInteger(user.id)) {
    throw new Error("GitHub returned an invalid identity");
  }
  return String(user.id);
}

async function callback(request: Request, env: WorkerEnv): Promise<Response> {
  if (request.method !== "GET") return new Response(null, { status: 405 });
  let resumed: ResumedUpstream<{ verifier: string }>;
  try {
    resumed = await oauthApi(env).finishUpstream<{ verifier: string }>(request);
  } catch (error) {
    const response = authorizationError(error);
    if (response) return response;
    throw error;
  }
  const { request: original, data, headers } = resumed;
  if (!allowedScopes(original.scope, env)) return denyRedirect(original, headers);
  const url = new URL(request.url);
  if (url.searchParams.has("error")) return denyRedirect(original, headers);
  const code = url.searchParams.get("code");
  if (!code || typeof data?.verifier !== "string") return denyRedirect(original, headers);

  const userId = await githubUserId(code, data.verifier, env);
  if (userId !== env.GITHUB_ALLOWED_USER_ID) return denyRedirect(original, headers);
  const { redirectTo } = await oauthApi(env).completeAuthorization({
    request: original,
    userId,
    metadata: {},
    scope: original.scope,
    props: { githubUserId: userId } satisfies GitHubProps,
  });
  headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers });
}

export function oauthProvider(env: WorkerEnv): OAuthProvider<WorkerEnv> {
  const resource = publicUrl(env);
  return new OAuthProvider<WorkerEnv>({
    apiRoute: "/mcp",
    apiHandler: {
      fetch(request, handlerEnv, context) {
        const auth = context as OAuthResourceContext<GitHubProps>;
        if (auth.props?.githubUserId !== handlerEnv.GITHUB_ALLOWED_USER_ID ||
            auth.auth.userId !== handlerEnv.GITHUB_ALLOWED_USER_ID ||
            !auth.auth.scope.includes(READ_SCOPE)) {
          return new Response("Forbidden", { status: 403 });
        }
        return handleMcp(request, handlerEnv, "oauth", auth.auth.scope);
      },
    },
    defaultHandler: {
      fetch(request, handlerEnv) {
        const path = new URL(request.url).pathname;
        if (path === "/authorize") return authorize(request, handlerEnv);
        if (path === "/oauth/callback") return callback(request, handlerEnv);
        return new Response("Not found", { status: 404 });
      },
    },
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    scopesSupported: supportedScopes(env),
    resourceMetadata: {
      resource: resource.href,
      authorization_servers: [resource.origin],
      scopes_supported: supportedScopes(env),
      resource_name: "Things MCP",
    },
    clientIdMetadataDocumentEnabled: true,
  });
}
