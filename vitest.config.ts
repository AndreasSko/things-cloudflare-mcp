import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./test/wrangler.toml" },
      miniflare: {
        bindings: {
          ALLOWED_ORIGINS: "https://trusted.example",
          MCP_BEARER_TOKEN: "test-token",
          GITHUB_CLIENT_ID: "test-github-client",
          GITHUB_CLIENT_SECRET: "test-github-secret",
          THINGS_BASE_URL: "https://things.test/version/1",
          THINGS_EMAIL: "person@example.test",
          THINGS_PASSWORD: "correct horse battery staple",
        },
      },
    }),
  ],
  test: {
    globals: false,
  },
});
