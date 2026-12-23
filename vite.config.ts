import cloudflare from "@cloudflare/oxlint-config/vite-plus";
import { defineConfig } from "vite-plus";

const generated = ["**/dist/**", "**/node_modules/**", "**/.vitepress/cache/**"];

export default defineConfig({
  fmt: {
    ignorePatterns: generated,
    printWidth: 100,
    semi: true,
    useTabs: false,
  },
  lint: {
    extends: [cloudflare],
    // The preset enables rules by name. These categories add the rest of each group.
    categories: {
      correctness: "error",
      perf: "error",
    },
    env: cloudflare.env,
    ignorePatterns: [...cloudflare.ignorePatterns, ...generated],
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
    },
    overrides: [
      {
        files: ["apps/e2e/app.js"],
        globals: { BUNDLE_FIXTURE_VARIANT: "readonly" },
      },
      {
        files: ["packages/vite/src/status.ts"],
        rules: {
          // The browser console is part of the bundle error-reporting contract.
          "no-console": ["error", { allow: ["error"] }],
        },
      },
      {
        files: ["packages/vite/src/**", "packages/vite/tests/**"],
        rules: {
          "vite-plus/prefer-vite-plus-imports": "off",
        },
      },
    ],
  },
  run: {
    cache: true,
  },
});
