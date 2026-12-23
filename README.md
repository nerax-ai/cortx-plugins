# Cortx Plugins

Official Cortx plugins built against the declarative Nerax plugin runtime.

This repository is one private Bun workspace with one lockfile. Published plugins
remain independent packages, while dependency resolution, builds, tests, and packed
consumer proof are coordinated from the repository root.

## Build from GitHub

Use Bun 1.3.14. Start in an empty directory. Keep the repositories next to each other: local workspace references use these directory names. This builds from source without installing private registry packages.

~~~sh
git clone https://github.com/nerax-ai/nerax.git
git clone https://github.com/nerax-ai/synax.git
git clone https://github.com/nerax-ai/cortx.git
git clone https://github.com/nerax-ai/cortx-plugins.git
(cd nerax && bun install --frozen-lockfile && bun run build)
(cd synax && bun install --frozen-lockfile && bun run build)
(cd cortx && bun install --frozen-lockfile && bun run build)
(cd cortx-plugins && bun install --frozen-lockfile && bun run build)
cd cortx-plugins
bun run test
~~~

## Packages

- [`workspace-tools`](./workspace-tools): workspace-scoped read, write, edit,
  search, list, and shell tools with plugin-wide filesystem/process grants.

## External UI composition example

[`examples/ui-composition`](./examples/ui-composition/README.md) demonstrates one
read-only operations Extension with separate Web, Ink TUI, and UI-free headless
entries. It is not a new package. It consumes verified public tarballs in isolated
temporary consumers, including frozen-lock installation, real HTTP/Ink execution,
strict public types, self-contained browser ESM and a licensed WOFF2 font.

```sh
bun --no-env-file run test:ui-composition --archives /absolute/path/to/verified-tarballs
bun --no-env-file run example:ui-composition --archives /absolute/path/to/verified-tarballs
```

The example guide includes trust/cleanup limits and the required native-browser
acceptance steps; starting its server is not itself a browser-test pass.

## Development

Use Bun 1.3.14 from the repository root:

```sh
bun install --frozen-lockfile
bun run lint
bun run typecheck
bun run test:core-conformance
bun test
bun run build
bun run prepack:all
bun run test:pack
```

`test:core-conformance` consumes the adjacent built Cortx Core through its public
API and Nerax-activated official tools. It checks final-input schema validation,
authorization after rewrites, terminal-event uniqueness, cancellation, deadlines,
scope disposal, and generation revocation. The real restricted process-tree
cases run on macOS and are explicitly skipped elsewhere.

`test:pack` builds the plugin, audits the tarball allowlist, and installs exact
local tarballs (including Core, SDK, Nerax and Synax) into a temporary consumer
outside this repository. It repeats a frozen-lock install, verifies declarations,
activates all seven tools and the provider through Nerax, and reruns the same Core
conformance suite against those installed packages. SHA-256 digests and the
consumer lock are recorded under the ignored `.artifacts/` directory. Build the
adjacent dependencies at the intended commits before running these checks; no
real model provider or credentials are needed.

## Release compatibility

`workspace-tools` is a version-locked first-party provider. Cortx lands the host
protocol first, then this repository publishes the matching provider. The
handshake records provider/package version, protocol version, `compatibleSince`,
individual capability versions, platform isolation, health, and repair actions.
Tests cover the temporary older-compatible rollout, the healthy matching pair,
and future-provider rejection; no incompatible state may fall back to unrestricted
filesystem or shell access.

Before release, run all four repository gates from a clean checkout:

```sh
bun run lint
bun run test
bun run build
bun run test:pack
```

## Contributing

See the [contribution guide](CONTRIBUTING.md) for language, commit, and release conventions.

## License and reporting

[MIT](LICENSE) for original code. See [third-party notices](THIRD_PARTY.md), [contributing](CONTRIBUTING.md) and [security reporting](SECURITY.md).
