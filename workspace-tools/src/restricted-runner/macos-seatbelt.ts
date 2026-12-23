import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Pointer } from 'bun:ffi';
import { spawnManagedRestrictedProcess } from './process-tree.js';
import type { RestrictedCommandRequest, RestrictedProcess, RestrictedRunner, RestrictedRunnerPolicy, RestrictedRunnerSupport } from './types.js';

export class MacOsSeatbeltRunner implements RestrictedRunner {
  readonly support: RestrictedRunnerSupport;
  readonly #policy: RestrictedRunnerPolicy;
  readonly #controller = new AbortController();

  constructor(policy: RestrictedRunnerPolicy, support: RestrictedRunnerSupport) {
    this.#policy = policy;
    this.support = support;
  }

  async run(request: RestrictedCommandRequest) {
    try {
      return await (await this.start(request)).result;
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async start(request: RestrictedCommandRequest): Promise<RestrictedProcess> {
    if (this.#policy.network.mode !== 'deny') {
      throw new Error('Destination-bound network requires the preview/egress proxy; raw shell network is unavailable.');
    }
    const requestedRoot = resolve(this.#policy.root);
    const root = await realpath(requestedRoot);
    const workspaceRoots = [...new Set([requestedRoot, root])];
    const workerTempPath = await mkdtemp(join(tmpdir(), 'cortx-restricted-worker-'));
    const workerTemp = await realpath(workerTempPath);
    const denied = await Promise.all(this.#policy.deniedPaths.map((path) => canonicalForProfile(path)));
    const protectedRoots = await Promise.all([homedir(), tmpdir()].map((path) => canonicalForProfile(path)));
    const profile = seatbeltProfile(workspaceRoots, workerTemp, denied, protectedRoots);
    const signal = anySignal([this.#controller.signal, request.signal]);
    const env = sanitizedEnvironment(this.#policy, workerTemp);
    const processLimit = await processLimitForCurrentUser(this.#policy.maxProcesses ?? 64);
    const command = resourceLimitedCommand(request.command, request.timeoutMs, this.#policy, processLimit);
    try {
      const managed = await spawnManagedRestrictedProcess({
        executable: '/usr/bin/sandbox-exec',
        args: ['-p', profile, '/bin/bash', '--noprofile', '--norc', '-c', command],
        options: { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] },
        timeoutMs: request.timeoutMs,
        signal,
        maxOutputBytes: this.#policy.maxOutputBytes ?? 1024 * 1024,
        onOutput: request.onOutput,
      });
      const result = managed.result.finally(() => rm(workerTempPath, { recursive: true, force: true }));
      return {
        get pid() { return managed.pid; },
        result,
        setOutputListener(listener) { managed.setOutputListener(listener); },
        write(input) { return managed.write(input); },
        cancel(reason) { return managed.cancel(reason); },
      };
    } catch (error) {
      await rm(workerTempPath, { recursive: true, force: true });
      throw error;
    }
  }

  close(reason?: unknown): void {
    this.#controller.abort(reason);
  }
}

function seatbeltProfile(workspaceRoots: string[], workerTemp: string, denied: string[], protectedRoots: string[]): string {
  const systemTemp = protectedRoots.at(-1)!;
  const xcrunCache = regexLiteral(`^${escapeRegex(systemTemp)}/xcrun_db$`);
  const xcrunCacheStaging = regexLiteral(`^${escapeRegex(systemTemp)}/xcrun_db-[^/]+$`);
  return [
    '(version 1)',
    '(deny default)',
    '(allow process*)',
    '(allow signal (target same-sandbox))',
    '(allow sysctl-read)',
    '(allow mach-lookup)',
    // macOS command startup reads evolving OS/Cryptex paths. Permit reads generally,
    // then deny user and temporary data outside the explicit workspace mounts.
    '(allow file-read*)',
    ...workspaceRoots.map((root) => `(allow file-read* file-write* (subpath ${scheme(root)}))`),
    `(allow file-read* file-write* (subpath ${scheme(workerTemp)}))`,
    '(allow file-write* (literal "/dev/null"))',
    // Apple's /usr/bin developer-tool shims use xcrun and create a bounded,
    // randomly named cache file in the current user's system temp directory.
    // Allow only that top-level cache shape; all other temp data remains denied.
    `(allow file-write* (regex ${xcrunCache}))`,
    `(allow file-write* (regex ${xcrunCacheStaging}))`,
    ...[...new Set(protectedRoots)].map((path) => denyReadOutside(
      path,
      workspaceRoots,
      workerTemp,
      path === systemTemp ? [xcrunCache, xcrunCacheStaging] : [],
    )),
    ...denied.map((path) => `(deny file-read* file-write* (subpath ${scheme(path)}))`),
    // Restricted development servers may listen only on the loopback interface.
    // No network-outbound rule is granted, so client egress remains denied.
    '(allow network-bind (local ip "localhost:*"))',
    '(allow network-inbound (local ip "localhost:*"))',
  ].join('\n');
}

function denyReadOutside(
  protectedRoot: string,
  workspaceRoots: string[],
  workerTemp: string,
  allowedPathRegexes: string[],
): string {
  const exceptions = [
    ...[...workspaceRoots, workerTemp].map((path) => `(require-not (subpath ${scheme(path)}))`),
    ...allowedPathRegexes.map((pattern) => `(require-not (regex ${pattern}))`),
  ]
    .join(' ');
  return `(deny file-read-data (require-all (subpath ${scheme(protectedRoot)}) ${exceptions}))`;
}

async function canonicalForProfile(path: string): Promise<string> {
  try { return await realpath(path); } catch { return path; }
}

function sanitizedEnvironment(policy: RestrictedRunnerPolicy, workerTemp: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of policy.environment.allow) {
    const value = policy.environment.values?.[name] ?? process.env[name];
    if (value !== undefined) env[name] = value;
  }
  env.PATH ??= '/usr/bin:/bin:/usr/sbin:/sbin';
  env.LANG ??= 'en_US.UTF-8';
  env.LC_ALL ??= 'en_US.UTF-8';
  env.TMPDIR = workerTemp;
  return env;
}

function resourceLimitedCommand(
  command: string,
  timeoutMs: number,
  policy: RestrictedRunnerPolicy,
  processLimit: number,
): string {
  const cpuSeconds = Math.max(1, Math.ceil(timeoutMs / 1_000) + 1);
  const openFiles = policy.maxOpenFiles ?? 64;
  return `ulimit -t ${cpuSeconds} && ulimit -n ${openFiles} && ulimit -u ${processLimit} && exec /bin/bash --noprofile --norc -c ${shellQuote(command)}`;
}

async function processLimitForCurrentUser(budget: number): Promise<number> {
  const uid = process.getuid?.();
  if (uid === undefined) return budget;
  const current = await processCountForUid(uid);
  if (current === undefined) {
    throw new Error('Cannot establish the current-user process count for the restricted worker.');
  }
  return Math.max(budget, current + budget);
}

type ProcListPids = (type: number, typeInfo: number, buffer: Pointer | null, bufferSize: number) => number;
let procListPidsFunction: Promise<ProcListPids | undefined> | undefined;

async function processCountForUid(uid: number): Promise<number | undefined> {
  const procListPids = await (procListPidsFunction ??= loadProcListPids());
  if (!procListPids) return undefined;
  let capacity = procListPids(4, uid, null, 0);
  if (capacity <= 0) return undefined;
  const { ptr } = await import('bun:ffi');
  for (let attempt = 0; attempt < 3; attempt++) {
    const buffer = Buffer.alloc(capacity);
    const used = procListPids(4, uid, ptr(buffer), buffer.length);
    if (used < 0) return undefined;
    if (used >= buffer.length) {
      capacity = buffer.length * 2;
      continue;
    }
    let count = 0;
    for (let offset = 0; offset + 4 <= used; offset += 4) {
      if (buffer.readInt32LE(offset) > 0) count++;
    }
    return count;
  }
  return undefined;
}

async function loadProcListPids(): Promise<ProcListPids | undefined> {
  try {
    const { dlopen, FFIType } = await import('bun:ffi');
    const library = dlopen('/usr/lib/libproc.dylib', {
      proc_listpids: {
        args: [FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.i32],
        returns: FFIType.i32,
      },
    });
    return library.symbols.proc_listpids as ProcListPids;
  } catch {
    return undefined;
  }
}

function scheme(value: string): string {
  return JSON.stringify(value);
}

function regexLiteral(value: string): string {
  return `#${JSON.stringify(value)}`;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function anySignal(signals: Array<AbortSignal | undefined>): AbortSignal {
  const active = signals.filter((signal): signal is AbortSignal => Boolean(signal));
  if (active.length === 0) return new AbortController().signal;
  if (active.length === 1) return active[0]!;
  return AbortSignal.any(active);
}
