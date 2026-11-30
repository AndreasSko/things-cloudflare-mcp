import { AccountDurableObject as AccountDurableObjectImpl } from "./account-do";
import type { WorkerEnv } from "./env";
import {
  isAuthorized,
  jsonResponse,
  notFound,
  unauthorized,
  withSafeRequestLogging,
} from "./http";
import { handleMcp } from "./mcp";
import { oauthProvider } from "./oauth";

export { AccountDurableObjectImpl as AccountDurableObject };

function accountStub(env: WorkerEnv): DurableObjectStub<AccountDurableObjectImpl> {
  const id = env.ACCOUNT.idFromName("default");
  return env.ACCOUNT.get(id);
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return jsonResponse({ ok: true });
    }

    if (url.pathname === "/internal/status") {
      return withSafeRequestLogging(request, "/internal/status", () => {
        if (!isAuthorized(request, env.MCP_BEARER_TOKEN)) {
          return unauthorized();
        }
        return accountStub(env).fetch("https://account.local/status");
      });
    }

    if (url.pathname === "/internal/sync") {
      return withSafeRequestLogging(request, "/internal/sync", () => {
        if (!isAuthorized(request, env.MCP_BEARER_TOKEN)) {
          return unauthorized();
        }
        return accountStub(env).fetch("https://account.local/sync");
      });
    }

    if (url.pathname === "/internal/diagnostics") {
      return withSafeRequestLogging(request, "/internal/diagnostics", () => {
        if (!isAuthorized(request, env.MCP_BEARER_TOKEN)) {
          return unauthorized();
        }
        return accountStub(env).fetch("https://account.local/internal/diagnostics");
      });
    }

    if (url.pathname === "/internal/mirror-restore") {
      return withSafeRequestLogging(request, "/internal/mirror-restore", () => {
        if (!isAuthorized(request, env.MCP_BEARER_TOKEN)) return unauthorized();
        if (!env.MIRROR_RESTORE_SHA256) return notFound();
        if (request.method !== "POST") return jsonResponse({ error: "method_not_allowed" }, { status: 405 });
        return accountStub(env).fetch(new Request("https://account.local/internal/mirror-restore", request));
      });
    }

    if (url.pathname === "/mcp") {
      return withSafeRequestLogging(request, "/mcp", () => {
        if (!env.MCP_BEARER_TOKEN) {
          return jsonResponse({ error: "mcp_not_configured" }, { status: 503 });
        }
        if (request.method === "OPTIONS" || isAuthorized(request, env.MCP_BEARER_TOKEN)) {
          return handleMcp(request, env);
        }
        if (!env.MCP_PUBLIC_URL || !env.GITHUB_CLIENT_ID ||
            !env.GITHUB_CLIENT_SECRET || !env.GITHUB_ALLOWED_USER_ID || !env.OAUTH_KV) {
          return jsonResponse({ error: "oauth_not_configured" }, { status: 503 });
        }
        return oauthProvider(env).fetch(request, env, ctx);
      });
    }

    if (url.pathname === "/authorize" || url.pathname.startsWith("/oauth/") ||
        url.pathname.startsWith("/.well-known/")) {
      if (!env.MCP_PUBLIC_URL || !env.GITHUB_CLIENT_ID ||
          !env.GITHUB_CLIENT_SECRET || !env.GITHUB_ALLOWED_USER_ID || !env.OAUTH_KV) {
        return jsonResponse({ error: "oauth_not_configured" }, { status: 503 });
      }
      return oauthProvider(env).fetch(request, env, ctx);
    }

    return notFound();
  },
};
