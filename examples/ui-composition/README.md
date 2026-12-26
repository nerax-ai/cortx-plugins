# One extension, three independent hosts

This author example demonstrates read-only operations diagnostics. It is not a new npm
package, Agent Plugin protocol or production operations tool. The business extension
combines a tool, a lifecycle decision, a command, configuration and limited interaction.
Web and TUI explicitly add their own presentation entry points. Core, Runtime, Server,
Client, TUI and Nerax come from real public-package tarballs. No source aliases or
private imports are allowed.

Both the data and language drivers are `controlled-sample`. They do not read user
settings, contact servers, run a shell, call paid models or execute user-installed
extensions. To connect production monitoring, replace the business reader and supply
permission, error and audit policies. The example grants no production access.

## Files and ownership

| File | Responsibility |
| --- | --- |
| `ops.ts` | UI-independent definition of `ops_diagnose`, pause policy, `/ops-status`, configuration and web data descriptors |
| `language.ts` | Deterministic offline language port producing real tool calls and responses each turn |
| `headless.ts` | Nerax Registry/EffectScope and Core with only six local public packages |
| `web.tsx`, `theme.css` | Independent React root, ShadowRoot-scoped styles, real font and `mount/update/dispose` |
| `tui.tsx` | Thin embedding of `createTuiHost`, Ink and AgentStore; business logic does not depend on it |
| `server.ts`, `page.tsx` | Isolated loopback server and public `WebExtensionRuntime`/`SessionController` page, not a copy of the workbench |
| `management.ts` | Observe completion with `operation.wait`, not a separate state machine |
| `build.ts`, tests | Prebuild, standalone consumer type checks and HTTP, Ink and headless acceptance |

Counters and reports in `snapshot()` show actual business activity and cleanup, not a
second inventory, runtime state or configuration store. Management state comes from
the registry. Message and tool history comes from AgentStore `activity`, not just the
current iteration's `toolCalls`.

The message renderer consumes both complete `text.content` (workbench and history)
and incremental `text_delta.delta` (sample page). It renders host-provided content on
each update, without accumulating a second history or treating complete messages as
deltas. React escapes model text. The standalone consumer's `web.check.tsx` covers both
events, empty content and untrusted HTML. Verify visible output separately in a real
workbench browser.

## Install and run

Use Bun 1.3.14 or a compatible version. Supply a directory of built packages, not
source. Its `sha256.json` maps package names to
`{ "archive": "package.tgz", "sha256": "64-digit hex digest" }`. Include
`@cortx-ai/{sdk,core,client,runtime,server,tui}`, `@nerax-ai/{logger,storage,plugin}`
and `@synax-ai/{sdk,core}`.

```sh
bun --no-env-file run test:ui-composition --archives /absolute/path/to/verified-tarballs
bun --no-env-file run example:ui-composition --archives /absolute/path/to/verified-tarballs
```

Alternatively, set `CORTX_UI_ARCHIVES`. The script:

1. Creates a standalone consumer outside the workspace, verifies and copies every
   tarball without rebuilding or rewriting upstream packages.
2. Installs, removes only that temporary consumer's node_modules and reinstalls with
   a frozen lock. Workspace, link and source references in the lock are rejected.
3. Type-checks strictly (`skipLibCheck:false`), builds an external single-file ESM
   and runs real Server, Runtime and Ink tests.
4. Creates a headless consumer with only six local packages and build type dependencies.
   Checks that React, Ink, Client, Server and TUI are absent, then runs the same
   business logic and a type canary without DOM types.
5. Retains the consumer, `bun.lock`, `package-proof.json` and build outputs. It prints
   the exact `OPS_CONSUMER` path. With `--serve`, it also prints a random loopback
   `OPS_BROWSER` address. Ctrl+C stops it. It does not take over port 5173.

The script runs `.check.ts(x)` acceptance files by explicit path. Repository-wide
`bun test` must not treat them as workspace tests with installed UI dependencies.
Existing workspace-tools tests and gates remain in place.

For a real terminal, run `bun --no-env-file example/tui.tsx` in the full consumer.
Use `r` to diagnose, `y/n/x` to answer the current confirmation, `c` for the same
command, `s` to target staging and `d/e/u` to disable, enable or uninstall. This
does not copy the default App or support arbitrary remote React components across hosts.

## Capabilities and limits

| Capability | Web | TUI | Headless |
| --- | --- | --- | --- |
| Tool and pause lifecycle | Same Runtime/tool | Same Runtime/tool | Same extension through Core |
| Command | Catalog command and panel button | registry.executeCommand | Definition retained; use original lease as needed |
| Settings | Submit via `context.configure` | `registry.configure` | Registry configuration |
| Views | Panel, settings, tool results, message renderer | Panel, settings, tool result renderer | No UI |
| Interaction | Confirm only | Confirm only | Unavailable; safe summary, never approval |
| Uninstall | Release root, FontFace, CSS/Blob assets and listeners | Clean scope and Ink root, restore original tool data | Clean effects and leases |

Pausing rejects the diagnostic tool via the lifecycle, never fabricating success.
Confirmation controls only the detail level of this read-only example. It is not tool
approval or a permission grant. Cancelling the confirmation produces a safe summary;
execution cancellation, timeout or failure produces a failure result.

Management HTTP `ok` or `accepted` does not mean completion. `management.ts` waits
with a bound via `operation.wait` on the same `/api/plugins/actions` and rejects
failed or cancelled operations. The Web author's `configure(): Promise<void>` signals
submission only. The UI does not claim activation until the remounted generation and
registry operation/configuration prove it. The settings form shows the submitted
draft, not a configuration database.

## Web delivery and font provenance

`build.ts` bundles React and ReactDOM in one self-contained ESM. There are no bare
imports, dynamic chunks, runtime npm installs or source compilation. The host uses
Bearer requests, SHA-256 checks and Blob modules. Theme CSS and fonts also come via
`context.asset()`. Tokens never appear in URLs. CSP permits same-origin connections
and Blob modules, CSS and fonts; no eval or unsafe-eval. Local style attributes require
`style-src 'unsafe-inline'`, not permission for inline scripts.

The frozen npm dependency [@fontsource/ibm-plex-mono 5.2.7](https://www.npmjs.com/package/@fontsource/ibm-plex-mono/v/5.2.7)
supplies `ibm-plex-mono-latin-400-normal.woff2` under OFL-1.1. No runtime CDN is needed.
The build preserves `FONT-LICENSE.txt` and `font-provenance.json` with source, version,
file and exact SHA-256, and checks the wOF2 header. The browser uses `FontFace.load()`
and `document.fonts.add()` with a unique family per mount, then `delete()` on disposal.
This Latin font covers the example's English text, not Chinese.

Trusted extension code is not sandboxed. Registered assets and host APIs can be
revoked, but ESM caches and malicious global side effects cannot be hot-unloaded.
Installing a resource Agent Plugin does not authorize such code.

## Real browser acceptance

Automated tests do not replace these checks.

1. Open `OPS_BROWSER`. Verify visible overview and settings, a Blob link in ShadowRoot,
   loaded fontStatus on `[data-ops-root]` and the unique family in `document.fonts`.
   Assets must use same-origin authenticated requests, without tokens in URLs.
2. Run diagnosis. Verify SessionController shows a pending confirmation. Select
   **Confirm details** and check for three sample items in the detailed tool report
   and real output in the message renderer. **Read real business telemetry** must show
   the same report, answered interaction, lifecycleCalls and an idle session.
3. Use `/ops-status` or the panel button. Verify commandCalls increases. Submit staging,
   wait for operation success and the new generation, then send a message to confirm
   the staging target. Pause and run again: expect a real failure, not a success report.
4. Switch or create sessions. The application view remains while the session renderer
   changes lifetimes. Disable to clean DOM, commands and fonts and restore default
   rendering for existing tools and messages. Enable to remount. Uninstall must leave
   no residue or readable old assets. Reloading the page is not proof of uninstall.
5. Toggle renderer conflict. A second explicitly trusted, enabled author declares
   the same matching key. Both renderers must be rejected with diagnostics and default
   output. Toggle again to recover. An untrusted module produces only an unavailable
   diagnostic and must not count as a conflict.
6. With `/?late=1`, mount returns its disposer 1500 ms late. Disable during the delay.
   The late return must not revive the extension. Compare page effects with actual
   fonts and DOM. Mount and disposal counts must balance. This is not a performance
   simulator or another lifecycle system.

Read-only telemetry includes the registry snapshot with operations, session facts and
business counters, not just labels. The HOST unit recorded isolated UI fixture and
protocol checks at pinned source. That is not a full ProductShell regression, the
26-flow release gate or acceptance of every Cortx page. Record the example's browser
results separately against exact source and tarball digests. Startup alone does not pass.
