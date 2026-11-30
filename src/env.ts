// Only the mirror and timezone are mandatory across production, local dev and
// synthetic tests. Generated production bindings include configured secrets;
// keep their optionality here so missing-configuration guards remain testable.
export interface WorkerEnv extends Pick<Cloudflare.Env, "ACCOUNT" | "THINGS_TIMEZONE"> {
  AUTO_SYNC_ENABLED?: string;
  OAUTH_KV?: KVNamespace;
  OAUTH_RATE_LIMITER?: RateLimit;
  MIRROR_RESTORE_SHA256?: string;
  MIRROR_RESTORE_HEAD_CHECK?: string;
  MCP_PUBLIC_URL?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GITHUB_ALLOWED_USER_ID?: string;
  OAUTH_ALLOWED_CLIENT_HOSTS?: string;
  ALLOWED_ORIGINS?: string;
  ENABLE_WRITE_TOOLS?: string;
  MCP_BEARER_TOKEN?: string;
  THINGS_EMAIL?: string;
  THINGS_PASSWORD?: string;
  THINGS_BASE_URL?: string;
  WRITE_DRY_RUN?: string;
}

export interface ThingsConfigStatus {
  configured: boolean;
  error?: {
    code: "things_credentials_missing" | "invalid_password_header";
    message: string;
  };
}

export function getThingsConfigStatus(env: WorkerEnv): ThingsConfigStatus {
  if (env.THINGS_EMAIL && env.THINGS_PASSWORD) {
    if (/[\x00-\x1f\x7f]/.test(env.THINGS_PASSWORD)) return {
      configured: false,
      error: { code: "invalid_password_header", message: "Things password contains invalid HTTP header control characters." },
    };
    return { configured: true };
  }

  return {
    configured: false,
    error: {
      code: "things_credentials_missing",
      message: "Things Cloud credentials are not configured.",
    },
  };
}
