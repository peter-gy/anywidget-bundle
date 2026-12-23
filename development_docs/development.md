# Development

Install locked dependencies:

Use uv 0.12.14 or newer. Dependency resolution waits two days after publication in both pnpm and uv.

```sh
pnpm install --frozen-lockfile
uv sync --frozen
pnpm --filter @anywidget-bundle/e2e exec playwright install --with-deps chromium
```

Run workspace validation:

```sh
make check test build
```

The Makefile exposes these workspace targets:

- `make build` builds the npm package, wheel, source distribution, and documentation site.
- `make check` runs formatting, Oxlint with the Cloudflare preset, Knip, and type checks across both languages.
- `make format` formats JavaScript and Python sources.
- `make test` runs Vitest, pytest, and the packed-package browser suite.
- `make e2e` builds and installs the npm tarball and Python wheels, then runs JupyterLab and marimo browser checks.

The browser suite validates a consumer wheel rebuilt from its source distribution, missing-chunk rejection during packaging, binary transport, lazy imports, module sharing between models, separation between builds, failover from disposed and silent models, kernel restarts, bounded object URLs, Python error reports, and Vite hot updates. Startup cases compare 1 with 20 models in JupyterLab and 1 with 8 in marimo, and attach source-byte and request counts to the test results under `dist/e2e`.

Start VitePress from its workspace package:

```sh
pnpm exec vp run -t @anywidget-bundle/docs#dev
```

## Validation by change

| Change           | Required evidence                                                     |
| ---------------- | --------------------------------------------------------------------- |
| Vite plugin      | Built fixture, manifest graph, bootstrap, and imported app            |
| Bundle app types | Object, sync factory, async factory, and cleanup coverage             |
| Module runtime   | Request correlation, import rewriting, sharing, failover, and cleanup |
| Python loader    | Manifest, allowlist, digests, binary response, and error-path tests   |
| Package metadata | npm tarball and loader wheel contents, isolated imports               |
| Documentation    | Production base-path build and browser smoke test                     |
| Workflow         | Local commands match workflow commands and artifact paths             |

Build output belongs under `dist` and package-local VitePress output. These paths stay untracked.

## Code analysis

The root `vite.config.ts` extends [`@cloudflare/oxlint-config`](https://github.com/cloudflare/oxlint-config), a shared rule set for [Oxlint](https://oxc.rs/docs/guide/usage/linter), and adds Oxlint's `correctness` and `perf` categories. Lint findings and TypeScript errors both fail `make check`. Scope a rule exception to the files that need it with an entry in `lint.overrides`, and state the reason in a comment.

Run `pnpm check:knip` to check unused files, dependencies, exports, and configuration hints. `knip.jsonc` records Vite's dynamically resolved build roots and the browser fixture entry points. The `uv` executable is supplied by the Python toolchain.
