# @cortx-ai/workspace-tools

Official workspace-scoped tools for Cortx.

Use Bun 1.3.14 or newer to run the plugin. Installing it with npm does not install Bun.
Node.js can import the package, but secure file mutations require Bun FFI on supported
macOS or Linux x64 hosts. They fail closed when the required primitives are unavailable.
Shell commands have separate sandbox requirements described below.

The package is version-locked first-party infrastructure. It contributes one executable
`runtime.workspaceProvider` in addition to Agent tools and profiles. Cortx Runtime owns
the provider Host scope, performs the protocol/capability handshake, and shares one
canonical workspace boundary between product use cases and Agent tools.

The plugin contributes seven executable `agent.tool` descriptors:

- `read`, `grep`, `find`, and `ls` inspect the active workspace.
- `write` and `edit` mutate files inside the active workspace.
- `bash` runs a command inside the active workspace.

It also contributes four metadata-only `runtime.toolProfile` descriptors: `none`,
`read-only`, `coding`, and `all`. Profiles select visible tools; they are never bound
as executable contributions.

## Declarative Contract

The Manifest owns names, descriptions, option schemas, permissions, and profile
membership. Plugin setup uses one `ctx.bind()` call for each executable tool and does
not redeclare metadata.

Every tool is referenced canonically as `<pluginId>/<contributionId>`:

```ts
[
  { use: '@cortx-ai/workspace-tools/read', options: { workingDirectory } },
  { use: '@cortx-ai/workspace-tools/edit', options: { workingDirectory } },
]
```

`workingDirectory` is required. The removed `cwd` alias and unknown factory options
are rejected.

## Grants and Lifetime

Activation requires all three plugin-wide grants:

- `filesystem.read`
- `filesystem.write`
- `process.spawn`

This is an intentional all-or-nothing privileged package. Profiles control tool
visibility only and do not weaken activation grants. Cortx owns supply admission,
candidate authorization, grant revisions, and Host scopes.

Every tool observes its contribution Host generation signal. Bash combines that
signal with the per-call `ToolContext.signal`. On Unix it creates an isolated process
group, requests `SIGTERM`, escalates the group to `SIGKILL` after one second, and
resolves only after the parent and descendants exit. Windows uses `taskkill /t` with
forced escalation. Abort reasons are not copied into tool results.

Path validation covers lexical containment, realpath containment, and symlink escape.
File opens anchor the verified parent directory and use no-follow semantics so a concurrent
ancestor symlink swap cannot redirect the final operation. Product storage such as `.cortx`
is denied by the same service policy used by the provider and Agent adapters.

Git and terminal commands share the same restricted runner. macOS uses Seatbelt.
Linux is disabled by default. Only isolated acceptance runs with `CORTX_VERIFY_LINUX_RUNNER=1`
may probe this adapter. Isolated tests do not certify the production host or its
seccomp policy. Do not enable it in production. It requires non-root execution, `/usr/bin/bwrap`, `/usr/bin/prlimit`, working user/PID/network
namespaces and a deployment-reviewed native BPF seccomp filter at
`/etc/cortx/restricted-worker.seccomp.bpf`. The file and parent directory must be root-owned and
not writable by group or others. Verify the profile on the target architecture: it must prevent
access to host Unix-domain sockets (including sockets inside a workspace), deny nested namespaces,
and allow the approved local tools. Do not install an allow-all profile. Linux is **not enabled**
by installing the executables alone. Windows remains unavailable.

The Linux worker binds the project at `/workspace`, uses isolated temporary storage and a fixed
system executable path, and does not mount the host home directory, runtime directories or package
caches. Git initializes without host templates or sample hooks. Use relative project paths. Provision denied paths before starting: missing or symlinked
targets are rejected. Only LANG and LC_ALL locale overrides are supported beyond fixed paths. Only use a dedicated project directory; do not put host
credentials, sockets or other host mounts in that directory. Linux raw egress and host port
forwarding are not supported by this runner. Limits include output, elapsed time, file size and
per-user process limits; this is not a per-worker memory quota.

Missing isolation returns `capability_unavailable`, never a host shell. Run the Linux acceptance
test with `CORTX_VERIFY_LINUX_RUNNER=1 bun test workspace-tools/test/sandbox.test.ts` as the same
non-root user on an isolated Linux host with the reviewed profile. It fails rather than skipping if
that environment does not support the runner.

Approval, command-output policy, and product-level redaction remain Host concerns.

## File save boundaries

`writeBinary`, `writeText`, `replaceText` and the corresponding provider and Agent
tools share the same save path.

- Stage content in a private file in the same directory, handle short writes, check
  cancellation before writing and committing, then replace once via a directory handle.
  A pre-commit failure never truncates the original. Reject hard links, special files,
  special modes and files owned by another user. Write permission on the parent cannot
  bypass a read-only target.
- On macOS, clear inherited ACLs and set mode `0600` before writing the temporary file.
  Preserve owner, group, mode, ACL and xattrs on replacement. For new files, restore the
  ACL inherited from the parent. File flags are not copied.
- On Linux, support is limited to verified x64/glibc systems and regular files without
  extra metadata on ext-family filesystems. Preserve owner, group and mode. Queries for
  filesystem type, inode flags, extended policies and xattr mappings must succeed. Only
  ordinary EXTENTS flags are allowed. Reject existing or inherited ACLs, visible or hidden
  xattrs, non-default project IDs, other flags, query failures and unsupported filesystems
  (including overlay). Never strip attributes first or require elevated container
  privileges. Verification used Ubuntu 22.04 in a container, Linux 6.8 and ext4; it does
  not establish support for arbitrary Linux hosts or filesystems.
- Before committing, recheck target identity, revision, the prepared temporary file's
  version, metadata and directory boundaries. A synchronization or confirmation failure
  after commit returns `workspace_save_committed_unconfirmed` with `details.committed=true`.
  Reread the file rather than retrying blindly.
- A shared Promise queue in one JS realm orders content writes, directory creation,
  moves and trash operations across providers, tools and separate module copies.
  Check cancellation as each queued task starts. Failures do not block later tasks.
  Reading, matching and saving a text edit are one queued operation.
- Reads do not wait for the write queue. They compare revisions before and after reading
  on the same file handle and check expected byte counts for full and truncated reads.
  Mixed or incomplete content cannot receive a successful revision. Provider text writes
  return the save result directly, not a later inspection that might see another write.
- The handshake uses the actual native load result. Failure to load save support does not
  prevent safe reads. The existing capability reason describes the limitation. Metadata
  restrictions are checked per file at save time. An available files/artifact capability
  does not guarantee every method or target is writable or introduce an operation-level
  read-only protocol. Native failures produce controlled typed errors, never disclose
  library paths and never fall back to truncating writes.

The queue does not cover workers or separate processes. It does not provide cross-process
compare-and-swap, transaction isolation against arbitrary hostile races or power-loss
durability. Web consumers must separately verify edit drafts, conflict presentation and
two-tab interactions. Package tests do not establish browser acceptance.

## Distribution

The package publishes Bun ESM JavaScript and declarations from `dist`. Package exports
and the Manifest runtime both point to `dist/index.js`. The tarball contains only
`dist`, `manifest.json`, `LICENSE`, `README.md`, and package metadata; source, tests, locks, and
TypeScript configuration are excluded.

## Development

Run from this directory after installing the root workspace:

```sh
bun run lint
bun run typecheck
bun test
bun run build
bun run prepack
bun run test:pack
```
