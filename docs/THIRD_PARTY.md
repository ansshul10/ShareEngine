# ShareEngine Third-Party Dependencies & Licenses

Generated directly from workspace Cargo metadata (`cargo metadata --format-version 1`) and pnpm license inventory (`pnpm -r licenses list --json`).

## 1. Supply-Chain Audit Status

- **Production Web Dependencies (`pnpm audit --prod`):** **0 known vulnerabilities** (`@bokuweb/zstd-wasm`, `uqr`).
- **Full Dev + Workspace npm Audit (`pnpm audit`):** `20` dev-only advisories (`14 moderate`, `4 high`, `2 critical`) confined exclusively to `lighthouse@12.8.2` (`puppeteer-core` / `extract-zip` [no patched version upstream] / `basic-ftp` / `zod` / `@sentry/node`) and `vitest@3.2.7` (`tinypool`). None of these dev/CI tools are bundled into `apps/web/dist/` or runtime binaries.
- **Rust Audit (`cargo audit`):** `cargo-audit` binary was not preinstalled locally; enforced in GitHub Actions via `rustsec/audit-check@v2` inside [ci.yml](../.github/workflows/ci.yml).

## 2. Production Web Runtime Dependencies (`apps/web`)

| Package | Version | License | Purpose |
|---|---|---|---|
| `@bokuweb/zstd-wasm` | `0.0.28` | `MIT` | Staged lazy-loaded zstd WASM compression kernel in I/O worker |
| `uqr` | `0.1.3` | `MIT` | Lightweight SVG QR matrix generator for pairing & `/j/<code>` rooms |

## 3. Direct Rust Workspace Dependencies (33 entries across 293 resolved crates)

| Crate | Version | License |
|---|---|---|
| `anyhow` | `1.0.105` | `MIT OR Apache-2.0` |
| `axum` | `0.8.9` | `MIT` |
| `blake3` | `1.8.9` | `CC0-1.0 OR Apache-2.0 OR Apache-2.0 WITH LLVM-exception` |
| `clap` | `4.6.10` | `MIT OR Apache-2.0` |
| `dashmap` | `6.2.1` | `MIT` |
| `futures-util` | `0.3.34` | `MIT OR Apache-2.0` |
| `hex` | `0.4.3` | `MIT OR Apache-2.0` |
| `hmac` | `0.12.1` | `MIT OR Apache-2.0` |
| `ipnet` | `2.12.3` | `MIT OR Apache-2.0` |
| `libc` | `0.2.192` | `MIT OR Apache-2.0` |
| `mdns-sd` | `0.23.1` | `Apache-2.0 OR MIT` |
| `mimalloc` | `0.1.52` | `MIT` |
| `quinn` | `0.11.12` | `MIT OR Apache-2.0` |
| `rand` | `0.9.5` | `MIT OR Apache-2.0` |
| `rand` | `0.10.5` | `MIT OR Apache-2.0` |
| `rcgen` | `0.13.2` | `MIT OR Apache-2.0` |
| `rfd` | `0.18.0` | `MIT` |
| `rustls` | `0.23.49` | `Apache-2.0 OR ISC OR MIT` |
| `serde` | `1.0.230` | `MIT OR Apache-2.0` |
| `serde_json` | `1.0.157` | `MIT OR Apache-2.0` |
| `sha2` | `0.10.9` | `MIT OR Apache-2.0` |
| `socket2` | `0.5.10` | `MIT OR Apache-2.0` |
| `socket2` | `0.6.7` | `MIT OR Apache-2.0` |
| `tempfile` | `3.27.0` | `MIT OR Apache-2.0` |
| `tokio` | `1.54.2` | `MIT` |
| `tokio-rustls` | `0.26.6` | `MIT OR Apache-2.0` |
| `tokio-tungstenite` | `0.26.2` | `MIT` |
| `tokio-tungstenite` | `0.29.0` | `MIT` |
| `tracing` | `0.1.45` | `MIT` |
| `tracing-subscriber` | `0.3.24` | `MIT` |
| `tray-icon` | `0.28.0` | `MIT OR Apache-2.0` |
| `ts-rs` | `10.1.0` | `MIT` |
| `zstd` | `0.14.5` | `BSD-3-Clause` |

### Transitive Rust License Summary (293 crates)

| SPDX License Expression | Crate Count |
|---|---|
| `MIT OR Apache-2.0` | 153 |
| `MIT` | 76 |
| `Apache-2.0 OR MIT` | 13 |
| `Zlib OR Apache-2.0 OR MIT` | 7 |
| `Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT` | 5 |
| `Unlicense OR MIT` | 4 |
| `MIT/Apache-2.0` | 4 |
| `ISC` | 4 |
| `BSD-3-Clause` | 3 |
| `MIT OR Apache-2.0 OR Zlib` | 2 |
| `MIT OR Zlib OR Apache-2.0` | 2 |
| `MIT OR Apache-2.0 OR LGPL-2.1-or-later` | 2 |
| `BSD-2-Clause OR Apache-2.0 OR MIT` | 2 |
| `0BSD OR MIT OR Apache-2.0` | 1 |
| `CC0-1.0 OR Apache-2.0 OR Apache-2.0 WITH LLVM-exception` | 1 |
| `CC0-1.0 OR MIT-0 OR Apache-2.0` | 1 |
| `Apache-2.0 AND MIT` | 1 |
| `Apache-2.0/MIT` | 1 |
| `MIT OR BSD-3-Clause` | 1 |
| `MIT AND BSD-3-Clause` | 1 |
| `MPL-2.0` | 1 |
| `Apache-2.0 AND ISC` | 1 |
| `Apache-2.0 OR ISC OR MIT` | 1 |
| `Apache-2.0 OR BSL-1.0` | 1 |
| `Apache-2.0` | 1 |
| `Apache-2.0 WITH LLVM-exception` | 1 |
| `(MIT OR Apache-2.0) AND Unicode-3.0` | 1 |
| `Zlib` | 1 |
| `BSD-3-Clause AND BSD-2-Clause` | 1 |

## 4. Workspace npm Development & Tooling Packages (383 unique packages)

| Package | Versions | License |
|---|---|---|
| `@bokuweb/zstd-wasm` | `0.0.28` | `MIT` |
| `@esbuild/win32-x64` | `0.25.12` | `MIT` |
| `@eslint-community/eslint-utils` | `4.10.1` | `MIT` |
| `@eslint-community/regexpp` | `4.12.4` | `MIT` |
| `@eslint/config-array` | `0.21.2` | `Apache-2.0` |
| `@eslint/config-helpers` | `0.4.2` | `Apache-2.0` |
| `@eslint/core` | `0.17.0` | `Apache-2.0` |
| `@eslint/eslintrc` | `3.3.7` | `MIT` |
| `@eslint/js` | `9.39.5` | `MIT` |
| `@eslint/object-schema` | `2.1.7` | `Apache-2.0` |
| `@eslint/plugin-kit` | `0.4.1` | `Apache-2.0` |
| `@fontsource/bebas-neue` | `5.3.1` | `OFL-1.1` |
| `@fontsource/inter` | `5.3.2` | `OFL-1.1` |
| `@formatjs/ecma402-abstract` | `2.3.6` | `MIT` |
| `@formatjs/fast-memoize` | `2.2.7` | `MIT` |
| `@formatjs/icu-messageformat-parser` | `2.11.4` | `MIT` |
| `@formatjs/icu-skeleton-parser` | `1.8.16` | `MIT` |
| `@formatjs/intl-localematcher` | `0.6.2` | `MIT` |
| `@humanfs/core` | `0.19.2` | `Apache-2.0` |
| `@humanfs/node` | `0.16.8` | `Apache-2.0` |
| `@humanfs/types` | `0.15.0` | `Apache-2.0` |
| `@humanwhocodes/module-importer` | `1.0.1` | `Apache-2.0` |
| `@humanwhocodes/retry` | `0.4.3` | `Apache-2.0` |
| `@isaacs/nonrecursive-glob-match` | `1.1.9` | `BlueOak-1.0.0` |
| `@jridgewell/gen-mapping` | `0.3.13` | `MIT` |
| `@jridgewell/remapping` | `2.3.5` | `MIT` |
| `@jridgewell/resolve-uri` | `3.1.3` | `MIT` |
| `@jridgewell/sourcemap-codec` | `1.6.0` | `MIT` |
| `@jridgewell/trace-mapping` | `0.3.31` | `MIT` |
| `@opentelemetry/api` | `1.10.0` | `Apache-2.0` |
| `@opentelemetry/api-logs` | `0.57.2` | `Apache-2.0` |
| `@opentelemetry/context-async-hooks` | `1.30.1` | `Apache-2.0` |
| `@opentelemetry/core` | `1.30.1` | `Apache-2.0` |
| `@opentelemetry/instrumentation` | `0.57.2` | `Apache-2.0` |
| `@opentelemetry/instrumentation-amqplib` | `0.46.1` | `Apache-2.0` |
| `@opentelemetry/instrumentation-connect` | `0.43.1` | `Apache-2.0` |
| `@opentelemetry/instrumentation-dataloader` | `0.16.1` | `Apache-2.0` |
| `@opentelemetry/instrumentation-express` | `0.47.1` | `Apache-2.0` |
| `@opentelemetry/instrumentation-fs` | `0.19.1` | `Apache-2.0` |
| `@opentelemetry/instrumentation-generic-pool` | `0.43.1` | `Apache-2.0` |
| `@opentelemetry/instrumentation-graphql` | `0.47.1` | `Apache-2.0` |
| `@opentelemetry/instrumentation-hapi` | `0.45.2` | `Apache-2.0` |
| `@opentelemetry/instrumentation-http` | `0.57.2` | `Apache-2.0` |
| `@opentelemetry/instrumentation-ioredis` | `0.47.1` | `Apache-2.0` |
| `@opentelemetry/instrumentation-kafkajs` | `0.7.1` | `Apache-2.0` |
| `@opentelemetry/instrumentation-knex` | `0.44.1` | `Apache-2.0` |
| `@opentelemetry/instrumentation-koa` | `0.47.1` | `Apache-2.0` |
| `@opentelemetry/instrumentation-lru-memoizer` | `0.44.1` | `Apache-2.0` |
| `@opentelemetry/instrumentation-mongodb` | `0.52.0` | `Apache-2.0` |
| `@opentelemetry/instrumentation-mongoose` | `0.46.1` | `Apache-2.0` |
| `@opentelemetry/instrumentation-mysql` | `0.45.1` | `Apache-2.0` |
| `@opentelemetry/instrumentation-mysql2` | `0.45.2` | `Apache-2.0` |
| `@opentelemetry/instrumentation-pg` | `0.51.1` | `Apache-2.0` |
| `@opentelemetry/instrumentation-redis-4` | `0.46.1` | `Apache-2.0` |
| `@opentelemetry/instrumentation-tedious` | `0.18.1` | `Apache-2.0` |
| `@opentelemetry/instrumentation-undici` | `0.10.1` | `Apache-2.0` |
| `@opentelemetry/redis-common` | `0.36.2` | `Apache-2.0` |
| `@opentelemetry/resources` | `1.30.1` | `Apache-2.0` |
| `@opentelemetry/sdk-trace-base` | `1.30.1` | `Apache-2.0` |
| `@opentelemetry/semantic-conventions` | `1.28.0, 1.45.0` | `Apache-2.0` |
| `@opentelemetry/sql-common` | `0.40.1` | `Apache-2.0` |
| `@paulirish/trace_engine` | `0.0.59` | `BSD-3-Clause` |
| `@playwright/test` | `1.66.1` | `Apache-2.0` |
| `@prisma/instrumentation` | `6.11.1` | `Apache-2.0` |
| `@puppeteer/browsers` | `2.13.2` | `Apache-2.0` |
| `@rollup/rollup-win32-x64-gnu` | `4.71.1` | `MIT` |
| `@rollup/rollup-win32-x64-msvc` | `4.71.1` | `MIT` |
| `@sentry/core` | `9.47.2` | `MIT` |
| `@sentry/node` | `9.47.2` | `MIT` |
| `@sentry/node-core` | `9.47.2` | `MIT` |
| `@sentry/opentelemetry` | `9.47.2` | `MIT` |
| `@sveltejs/acorn-typescript` | `1.0.13` | `MIT` |
| `@sveltejs/load-config` | `0.2.4` | `MIT` |
| `@sveltejs/vite-plugin-svelte` | `5.1.1` | `MIT` |
| `@sveltejs/vite-plugin-svelte-inspector` | `4.0.1` | `MIT` |
| `@tootallnate/quickjs-emscripten` | `0.23.0` | `MIT` |
| `@types/chai` | `5.2.3` | `MIT` |
| `@types/connect` | `3.4.38` | `MIT` |
| `@types/deep-eql` | `4.0.2` | `MIT` |
| `@types/estree` | `1.0.11` | `MIT` |
| `@types/json-schema` | `7.0.15` | `MIT` |
| `@types/mysql` | `2.15.26` | `MIT` |
| `@types/node` | `22.20.8` | `MIT` |
| `@types/node-forge` | `1.3.14` | `MIT` |
| `@types/pg` | `8.6.1` | `MIT` |
| `@types/pg-pool` | `2.0.6` | `MIT` |
| `@types/shimmer` | `1.2.0` | `MIT` |
| `@types/tedious` | `4.0.14` | `MIT` |
| `@types/yauzl` | `2.10.3` | `MIT` |
| `@typescript-eslint/eslint-plugin` | `8.76.0` | `MIT` |
| `@typescript-eslint/parser` | `8.76.0` | `MIT` |
| `@typescript-eslint/project-service` | `8.76.0` | `MIT` |
| `@typescript-eslint/scope-manager` | `8.76.0` | `MIT` |
| `@typescript-eslint/tsconfig-utils` | `8.76.0` | `MIT` |
| `@typescript-eslint/type-utils` | `8.76.0` | `MIT` |
| `@typescript-eslint/types` | `8.76.0` | `MIT` |
| `@typescript-eslint/typescript-estree` | `8.76.0` | `MIT` |
| `@typescript-eslint/utils` | `8.76.0` | `MIT` |
| `@typescript-eslint/visitor-keys` | `8.76.0` | `MIT` |
| `@vitest/expect` | `3.2.7` | `MIT` |
| `@vitest/mocker` | `3.2.7` | `MIT` |
| `@vitest/pretty-format` | `3.2.7` | `MIT` |
| `@vitest/runner` | `3.2.7` | `MIT` |
| `@vitest/snapshot` | `3.2.7` | `MIT` |
| `@vitest/spy` | `3.2.7` | `MIT` |
| `@vitest/utils` | `3.2.7` | `MIT` |
| `acorn` | `8.19.2` | `MIT` |
| `acorn-import-attributes` | `1.9.5` | `MIT` |
| `acorn-jsx` | `5.3.2` | `MIT` |
| `agent-base` | `7.1.4` | `MIT` |
| `ajv` | `6.15.0` | `MIT` |
| `ansi-colors` | `4.1.3` | `MIT` |
| `ansi-regex` | `5.0.1` | `MIT` |
| `ansi-styles` | `4.3.0` | `MIT` |
| `argparse` | `2.0.1` | `Python-2.0` |
| `aria-query` | `5.3.1` | `Apache-2.0` |
| `assertion-error` | `2.0.1` | `MIT` |
| `ast-types` | `0.13.4` | `MIT` |
| `atomically` | `2.1.1` | `MIT` |
| `axe-core` | `4.14.1` | `MPL-2.0` |
| `axobject-query` | `4.1.0` | `Apache-2.0` |
| `b4a` | `1.9.1` | `Apache-2.0` |
| `balanced-match` | `1.0.2, 4.0.4` | `MIT` |
| `bare-buffer` | `3.7.4` | `Apache-2.0` |
| `bare-events` | `2.10.3` | `Apache-2.0` |
| `bare-fs` | `4.10.0` | `Apache-2.0` |
| `bare-path` | `3.1.3` | `Apache-2.0` |
| `bare-stream` | `2.13.4` | `Apache-2.0` |
| `bare-url` | `2.7.0` | `Apache-2.0` |
| `basic-ftp` | `5.3.1` | `MIT` |
| `brace-expansion` | `1.1.22, 2.1.8, 5.1.6` | `MIT` |
| `buffer-crc32` | `0.2.13` | `MIT` |
| `cac` | `6.7.14` | `MIT` |
| `callsites` | `3.1.0` | `MIT` |
| `chai` | `5.3.3` | `MIT` |
| `chalk` | `4.1.2` | `MIT` |
| `check-error` | `2.1.3` | `MIT` |
| `chokidar` | `4.0.3` | `MIT` |
| `chrome-launcher` | `1.2.3` | `Apache-2.0` |
| `chromium-bidi` | `14.0.0` | `Apache-2.0` |
| `cjs-module-lexer` | `1.4.3` | `MIT` |
| `cliui` | `8.0.1` | `ISC` |
| `color-convert` | `2.0.1` | `MIT` |
| `color-name` | `1.1.4` | `MIT` |
| `concat-map` | `0.0.1` | `MIT` |
| `configstore` | `7.1.0` | `BSD-2-Clause` |
| `cross-spawn` | `7.1.2` | `MIT` |
| `csp_evaluator` | `1.1.5` | `Apache-2.0` |
| `data-uri-to-buffer` | `6.0.2` | `MIT` |
| `debug` | `4.4.3` | `MIT` |
| `decimal.js` | `10.6.0` | `MIT` |
| `deep-eql` | `5.0.2` | `MIT` |
| `deep-is` | `0.1.4` | `MIT` |
| `deepmerge` | `4.3.1` | `MIT` |
| `define-lazy-prop` | `2.0.0` | `MIT` |
| `degenerator` | `5.0.1` | `MIT` |
| `devalue` | `6.0.4` | `MIT` |
| `devtools-protocol` | `0.0.1507524, 0.0.1608973` | `BSD-3-Clause` |
| `dot-prop` | `9.0.0` | `MIT` |
| `emoji-regex` | `8.0.0` | `MIT` |
| `end-of-stream` | `1.4.5` | `MIT` |
| `enquirer` | `2.4.1` | `MIT` |
| `es-errors` | `1.3.0` | `MIT` |
| `es-module-lexer` | `1.7.0` | `MIT` |
| `esbuild` | `0.25.12` | `MIT` |
| `escalade` | `3.2.0` | `MIT` |
| `escape-string-regexp` | `4.0.0` | `MIT` |
| `escodegen` | `2.1.0` | `BSD-2-Clause` |
| `eslint` | `9.39.5` | `MIT` |
| `eslint-plugin-svelte` | `3.24.1` | `MIT` |
| `eslint-scope` | `8.4.0` | `BSD-2-Clause` |
| `eslint-visitor-keys` | `3.4.3, 4.2.1, 5.0.1` | `Apache-2.0` |
| `esm-env` | `1.2.2` | `MIT` |
| `espree` | `10.4.0` | `BSD-2-Clause` |
| `esprima` | `4.0.1` | `BSD-2-Clause` |
| `esquery` | `1.7.0` | `BSD-3-Clause` |
| `esrap` | `2.4.2` | `MIT` |
| `esrecurse` | `4.3.0` | `BSD-2-Clause` |
| `estraverse` | `5.3.0` | `BSD-2-Clause` |
| `estree-walker` | `3.0.3` | `MIT` |
| `esutils` | `2.0.3` | `BSD-2-Clause` |
| `events-universal` | `1.0.1` | `Apache-2.0` |
| `expect-type` | `1.4.0` | `Apache-2.0` |
| `extract-zip` | `2.0.1` | `BSD-2-Clause` |
| `fast-deep-equal` | `3.1.3` | `MIT` |
| `fast-fifo` | `1.3.2` | `MIT` |
| `fast-json-stable-stringify` | `2.1.0` | `MIT` |
| `fast-levenshtein` | `2.0.6` | `MIT` |
| `fd-slicer` | `1.1.0` | `MIT` |
| `fdir` | `6.5.0` | `MIT` |
| `file-entry-cache` | `8.0.0` | `MIT` |
| `find-up` | `5.0.0` | `MIT` |
| `flat-cache` | `4.0.1` | `MIT` |
| `flatted` | `3.6.1` | `ISC` |
| `fontverter` | `2.1.0` | `BSD-3-Clause` |
| `forwarded-parse` | `2.1.2` | `MIT` |
| `function-bind` | `1.1.2` | `MIT` |
| `get-caller-file` | `2.0.5` | `ISC` |
| `get-stream` | `5.2.0` | `MIT` |
| `get-uri` | `6.0.5` | `MIT` |
| `glob-parent` | `6.0.2` | `ISC` |
| `globals` | `14.0.0, 16.5.0` | `MIT` |
| `graceful-fs` | `4.2.12` | `BlueOak-1.0.0` |
| `harfbuzzjs` | `1.6.4` | `MIT` |
| `has-flag` | `4.0.0` | `MIT` |
| `hash-wasm` | `4.13.0` | `MIT` |
| `hasown` | `2.0.4` | `MIT` |
| `http-link-header` | `1.1.4` | `MIT` |
| `http-proxy-agent` | `7.0.2` | `MIT` |
| `https-proxy-agent` | `7.0.6` | `MIT` |
| `ignore` | `5.3.2, 7.0.18` | `MIT` |
| `image-ssim` | `0.2.0` | `MIT` |
| `import-fresh` | `3.3.1` | `MIT` |
| `import-in-the-middle` | `1.15.0` | `Apache-2.0` |
| `imurmurhash` | `0.1.4` | `MIT` |
| `intl-messageformat` | `10.7.18` | `BSD-3-Clause` |
| `ip-address` | `10.7.7` | `MIT` |
| `is-core-module` | `2.19.0` | `MIT` |
| `is-docker` | `2.2.1` | `MIT` |
| `is-extglob` | `2.1.1` | `MIT` |
| `is-fullwidth-code-point` | `3.0.0` | `MIT` |
| `is-glob` | `4.0.3` | `MIT` |
| `is-reference` | `3.0.3` | `MIT` |
| `is-wsl` | `2.2.0` | `MIT` |
| `isexe` | `2.0.0` | `ISC` |
| `jpeg-js` | `0.4.4` | `BSD-3-Clause` |
| `js-library-detector` | `6.7.0` | `MIT` |
| `js-tokens` | `9.0.1` | `MIT` |
| `js-yaml` | `4.3.3` | `MIT` |
| `json-buffer` | `3.0.1` | `MIT` |
| `json-schema-traverse` | `0.4.1` | `MIT` |
| `json-stable-stringify-without-jsonify` | `1.0.1` | `MIT` |
| `keyv` | `4.5.4` | `MIT` |
| `kleur` | `4.1.5` | `MIT` |
| `known-css-properties` | `0.37.0` | `MIT` |
| `legacy-javascript` | `0.0.4` | `Apache-2.0` |
| `levn` | `0.4.1` | `MIT` |
| `lighthouse` | `12.8.2` | `Apache-2.0` |
| `lighthouse-logger` | `2.0.2` | `Apache-2.0` |
| `lighthouse-stack-packs` | `1.12.2` | `Apache-2.0` |
| `lilconfig` | `2.1.0` | `MIT` |
| `locate-character` | `3.0.0` | `MIT` |
| `locate-path` | `6.0.0` | `MIT` |
| `lodash-es` | `4.18.1` | `MIT` |
| `lodash.merge` | `4.6.2` | `MIT` |
| `lookup-closest-locale` | `6.2.0` | `MIT` |
| `loupe` | `3.2.1` | `MIT` |
| `lru-cache` | `7.18.3` | `ISC` |
| `magic-string` | `0.30.21` | `MIT` |
| `marky` | `1.3.0` | `Apache-2.0` |
| `metaviewport-parser` | `0.3.0` | `MIT` |
| `minimatch` | `11.0.19` | `BlueOak-1.0.0` |
| `minimatch` | `3.1.5, 9.0.9` | `ISC` |
| `mitt` | `3.0.1` | `MIT` |
| `module-details-from-path` | `1.0.4` | `MIT` |
| `mri` | `1.2.0` | `MIT` |
| `ms` | `2.1.3` | `MIT` |
| `nanoid` | `3.3.20` | `MIT` |
| `natural-compare` | `1.4.0` | `MIT` |
| `netmask` | `2.1.3` | `MIT` |
| `node-forge` | `1.4.5` | `(BSD-3-Clause OR GPL-2.0)` |
| `once` | `1.4.0` | `ISC` |
| `open` | `8.4.2` | `MIT` |
| `optionator` | `0.9.4` | `MIT` |
| `p-limit` | `3.1.0` | `MIT` |
| `p-locate` | `5.0.0` | `MIT` |
| `pac-proxy-agent` | `7.2.0` | `MIT` |
| `pac-resolver` | `7.0.1` | `MIT` |
| `pako` | `1.0.11` | `(MIT AND Zlib)` |
| `parent-module` | `1.0.1` | `MIT` |
| `parse-cache-control` | `1.0.1` | `BSD` |
| `path-exists` | `4.0.0` | `MIT` |
| `path-key` | `3.1.1` | `MIT` |
| `path-parse` | `1.0.7` | `MIT` |
| `pathe` | `2.0.3` | `MIT` |
| `pathval` | `2.0.1` | `MIT` |
| `pend` | `1.2.0` | `MIT` |
| `pg-int8` | `1.0.1` | `ISC` |
| `pg-protocol` | `1.16.1` | `MIT` |
| `pg-types` | `2.2.0` | `MIT` |
| `picocolors` | `1.1.1` | `ISC` |
| `picomatch` | `4.0.7` | `MIT` |
| `playwright` | `1.66.1` | `Apache-2.0` |
| `playwright-core` | `1.66.1` | `Apache-2.0` |
| `postcss` | `8.5.35` | `MIT` |
| `postcss-load-config` | `3.1.4` | `MIT` |
| `postcss-safe-parser` | `7.1.0` | `MIT` |
| `postcss-scss` | `4.0.9` | `MIT` |
| `postcss-selector-parser` | `7.2.1` | `MIT` |
| `postgres-array` | `2.0.0` | `MIT` |
| `postgres-bytea` | `1.0.1` | `MIT` |
| `postgres-date` | `1.0.7` | `MIT` |
| `postgres-interval` | `1.2.0` | `MIT` |
| `prelude-ls` | `1.2.1` | `MIT` |
| `progress` | `2.0.3` | `MIT` |
| `proxy-agent` | `6.5.0` | `MIT` |
| `proxy-from-env` | `1.1.0` | `MIT` |
| `pump` | `3.0.4` | `MIT` |
| `punycode` | `2.3.1` | `MIT` |
| `puppeteer-core` | `24.43.1` | `Apache-2.0` |
| `readdirp` | `4.1.2` | `MIT` |
| `require-directory` | `2.1.1` | `MIT` |
| `require-in-the-middle` | `7.5.2` | `MIT` |
| `resolve` | `1.22.14` | `MIT` |
| `resolve-from` | `4.0.0` | `MIT` |
| `robots-parser` | `3.1.2` | `MIT` |
| `rollup` | `4.71.1` | `MIT` |
| `sade` | `1.8.1` | `MIT` |
| `selfsigned` | `2.4.1` | `MIT` |
| `semver` | `7.8.6` | `ISC` |
| `shebang-command` | `2.0.0` | `MIT` |
| `shebang-regex` | `3.0.0` | `MIT` |
| `shimmer` | `1.2.1` | `BSD-2-Clause` |
| `siginfo` | `2.0.0` | `ISC` |
| `smart-buffer` | `4.2.0` | `MIT` |
| `socks` | `2.8.11` | `MIT` |
| `socks-proxy-agent` | `8.0.5` | `MIT` |
| `source-map` | `0.6.1` | `BSD-3-Clause` |
| `source-map-js` | `1.3.0` | `BSD-3-Clause` |
| `speedline-core` | `1.5.0` | `MIT` |
| `stackback` | `0.0.2` | `MIT` |
| `std-env` | `3.10.0` | `MIT` |
| `streamx` | `2.28.1` | `MIT` |
| `string-width` | `4.2.3` | `MIT` |
| `strip-ansi` | `6.0.1` | `MIT` |
| `strip-json-comments` | `3.1.1` | `MIT` |
| `strip-literal` | `3.1.0` | `MIT` |
| `stubborn-fs` | `2.0.0` | `MIT` |
| `stubborn-utils` | `1.0.2` | `MIT` |
| `subset-font` | `2.10.0` | `BSD-3-Clause` |
| `supports-color` | `7.2.0` | `MIT` |
| `supports-preserve-symlinks-flag` | `1.0.0` | `MIT` |
| `svelte` | `5.62.0` | `MIT` |
| `svelte-check` | `4.8.1` | `MIT` |
| `svelte-eslint-parser` | `1.13.0` | `MIT` |
| `tar-fs` | `3.1.4` | `MIT` |
| `tar-stream` | `3.3.0` | `MIT` |
| `teex` | `1.0.1` | `MIT` |
| `text-decoder` | `1.2.7` | `Apache-2.0` |
| `third-party-web` | `0.27.0, 0.30.0` | `MIT` |
| `tinybench` | `2.9.0` | `MIT` |
| `tinyexec` | `0.3.2` | `MIT` |
| `tinyglobby` | `0.2.17` | `MIT` |
| `tinypool` | `1.1.1` | `MIT` |
| `tinyrainbow` | `2.0.0` | `MIT` |
| `tinyspy` | `4.0.6` | `MIT` |
| `tldts-core` | `7.6.10` | `MIT` |
| `tldts-icann` | `7.6.10` | `MIT` |
| `ts-api-utils` | `2.5.0` | `MIT` |
| `tslib` | `2.9.1` | `0BSD` |
| `type-check` | `0.4.0` | `MIT` |
| `type-fest` | `4.41.0` | `(MIT OR CC0-1.0)` |
| `typed-query-selector` | `2.12.4` | `MIT` |
| `typescript` | `5.9.3` | `Apache-2.0` |
| `typescript-eslint` | `8.76.0` | `MIT` |
| `undici-types` | `6.21.0` | `MIT` |
| `uqr` | `0.1.3` | `MIT` |
| `uri-js` | `4.4.1` | `BSD-2-Clause` |
| `util-deprecate` | `1.0.2` | `MIT` |
| `vite` | `6.4.6` | `MIT` |
| `vite-node` | `3.2.4` | `MIT` |
| `vitefu` | `1.1.4` | `MIT` |
| `vitest` | `3.2.7` | `MIT` |
| `wawoff2` | `2.0.1` | `MIT` |
| `webdriver-bidi-protocol` | `0.4.1` | `Apache-2.0` |
| `when-exit` | `2.1.5` | `MIT` |
| `which` | `2.0.2` | `ISC` |
| `why-is-node-running` | `2.3.0` | `MIT` |
| `woff2sfnt-sfnt2woff` | `1.0.0` | `MIT` |
| `word-wrap` | `1.2.5` | `MIT` |
| `wrap-ansi` | `7.0.0` | `MIT` |
| `wrappy` | `1.0.2` | `ISC` |
| `ws` | `7.5.16, 8.23.4` | `MIT` |
| `xdg-basedir` | `5.1.0` | `MIT` |
| `xtend` | `4.0.2` | `MIT` |
| `y18n` | `5.0.8` | `ISC` |
| `yaml` | `1.10.3` | `ISC` |
| `yargs` | `17.7.3` | `MIT` |
| `yargs-parser` | `21.1.1` | `ISC` |
| `yauzl` | `2.10.0` | `MIT` |
| `yocto-queue` | `0.1.0` | `MIT` |
| `zimmerframe` | `1.1.5` | `MIT` |
| `zod` | `3.25.76` | `MIT` |
