import { constants } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { spawnManagedRestrictedProcess } from './process-tree.js';
import type { RestrictedCommandRequest, RestrictedProcess, RestrictedRunner, RestrictedRunnerPolicy, RestrictedRunnerSupport } from './types.js';

export const BWRAP = '/usr/bin/bwrap';
export const PRLIMIT = '/usr/bin/prlimit';
const PROFILE = '/etc/cortx/restricted-worker.seccomp.bpf';
const SYSTEM_PATHS = ['/usr/bin', '/usr/lib', '/usr/lib64', '/lib', '/lib64', '/bin'];

async function openProfile(): Promise<FileHandle> {
  for (const path of ['/etc', dirname(PROFILE)]) {
    const directory = await lstat(path);
    if (!directory.isDirectory() || directory.uid !== 0 || (directory.mode & 0o022)) {
      throw new Error('The Linux seccomp profile directory is not trusted.');
    }
  }
  const profile = await open(PROFILE, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await profile.stat();
    if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022) || stat.size < 8 || stat.size > 32_768 || stat.size % 8) {
      throw new Error('The Linux seccomp profile is not a trusted BPF file.');
    }
    return profile;
  } catch (error) {
    await profile.close();
    throw error;
  }
}

function sandboxArgs() {
  return [
    '--unshare-user', '--disable-userns', '--unshare-pid', '--unshare-net', '--unshare-ipc', '--unshare-uts',
    '--cap-drop', 'ALL', '--die-with-parent', '--new-session', '--clearenv',
    '--proc', '/proc', '--dev', '/dev', '--size', '67108864', '--tmpfs', '/tmp',
    ...SYSTEM_PATHS.flatMap(path => ['--ro-bind-try', path, path]),
    '--seccomp', '3',
  ];
}

export async function probeLinuxRunner(): Promise<string | undefined> {
  if (process.platform !== 'linux' || !process.getuid?.()) return 'Linux restricted workers require a non-root service user.';
  let file: FileHandle;
  try {
    file = await openProfile();
  } catch {
    return `Install a root-owned, audited seccomp profile at ${PROFILE}.`;
  }
  try {
    const process = await spawnManagedRestrictedProcess({
      executable: PRLIMIT,
      args: ['--nofile=64:64', '--', BWRAP, ...sandboxArgs(), '--', '/usr/bin/true'],
      options: { env: {}, stdio: ['ignore', 'pipe', 'pipe', file.fd] },
      timeoutMs: 2_000, maxOutputBytes: 2048,
    });
    return (await process.result).success ? undefined : 'Linux namespaces or seccomp could not be applied by bubblewrap.';
  } finally {
    await file.close();
  }
}

export class LinuxBubblewrapRunner implements RestrictedRunner {
  readonly #controller = new AbortController();
  readonly #running = new Set<Promise<unknown>>();

  constructor(private readonly policy: RestrictedRunnerPolicy, readonly support: RestrictedRunnerSupport) {}

  async run(request: RestrictedCommandRequest) {
    try {
      return await (await this.start(request)).result;
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async start(request: RestrictedCommandRequest): Promise<RestrictedProcess> {
    if (process.platform !== 'linux' || !process.getuid?.()) throw new Error('Linux restricted workers require a non-root service user.');
    if (!this.support.available) throw new Error(this.support.reason ?? 'Linux restricted worker unavailable.');
    if (this.policy.network.mode !== 'deny') throw new Error('Destination-bound network is unavailable for Linux shell workers.');
    const signal = request.signal ? AbortSignal.any([request.signal, this.#controller.signal]) : this.#controller.signal;
    signal.throwIfAborted();
    const requested = resolve(this.policy.root);
    const root = await realpath(requested);
    if ([homedir(), '/home', '/root', '/srv', '/tmp', '/var', '/mnt', '/opt'].some(path => inside(root, path)) ||
        ['/etc', '/dev', '/sys', '/proc', '/usr', '/run', ...SYSTEM_PATHS].some(path => inside(path, root))) {
      throw new Error('Use a dedicated project directory for the Linux restricted worker.');
    }
    const masks: string[] = [];
    const paths = this.policy.deniedPaths.map(path => {
      const absolute = resolve(path);
      return inside(requested, absolute) ? resolve(root, relative(requested, absolute)) : absolute;
    }).sort((a, b) => a.length - b.length);
    const masked: string[] = [];
    for (const path of paths) {
      if (inside(path, root)) throw new Error('Restricted worker workspace is denied by policy.');
      if (['/proc', '/dev', ...SYSTEM_PATHS].some(system => inside(system, path) || inside(path, system))) {
        throw new Error('Cannot exclude a required Linux system path from the worker.');
      }
      if (!inside(root, path) || masked.some(parent => inside(parent, path))) continue;
      // Do not follow mutable symlink ancestors through the writable bind mount.
      let current = root;
      let info;
      for (const segment of relative(root, path).split(sep)) {
        current = join(current, segment);
        info = await lstat(current, { throwIfNoEntry: false });
        if (!info) break;
        if (info.isSymbolicLink()) throw new Error(`Cannot safely mask workspace path: ${basename(path)}`);
      }
      if (!info) throw new Error('Cannot mask an absent workspace path; provision denied paths before starting the worker.');
      const destination = join('/workspace', relative(root, path));
      if (info.isDirectory()) masks.push('--perms', '0000', '--size', '4096', '--tmpfs', destination, '--remount-ro', destination);
      else if (info.isFile()) masks.push('--ro-bind', '/dev/null', destination);
      else throw new Error(`Cannot safely mask workspace path: ${basename(path)}`);
      masked.push(path);
    }

    // Never copy arbitrary host environment values to bwrap's command line.
    const env = new Map([['HOME', '/tmp'], ['TMPDIR', '/tmp'], ['PATH', '/usr/bin:/bin']]);
    // Git has no host templates in this mount namespace; initialize without copying hooks.
    env.set('GIT_TEMPLATE_DIR', '');
    for (const key of this.policy.environment.allow) {
      if (env.has(key)) continue;
      if (key !== 'LANG' && key !== 'LC_ALL') throw new Error('Linux workers only support locale overrides.');
      const value = this.policy.environment.values?.[key] ?? process.env[key];
      if (value && /^[a-zA-Z0-9_.@-]{1,64}$/.test(value)) env.set(key, value);
    }
    const output = this.policy.maxOutputBytes ?? 1024 * 1024;
    const limit = (name: string, value: number) => `--${name}=${value}:${value}`;
    const profile = await openProfile();
    try {
      signal.throwIfAborted();
      const managed = await spawnManagedRestrictedProcess({
        executable: PRLIMIT,
        args: [
          limit('cpu', Math.max(1, Math.ceil(request.timeoutMs / 1000) + 1)),
          limit('nproc', this.policy.maxProcesses ?? 64), limit('nofile', this.policy.maxOpenFiles ?? 64),
          limit('fsize', 256 * 1024 * 1024), limit('core', 0),
          '--', BWRAP, ...sandboxArgs(), '--bind', root, '/workspace', ...masks, '--chdir', '/workspace',
          ...[...env].flatMap(([key, value]) => ['--setenv', key, value]),
          '--', '/bin/bash', '--noprofile', '--norc', '-c', request.command,
        ],
        options: { env: {}, stdio: ['pipe', 'pipe', 'pipe', profile.fd] },
        timeoutMs: request.timeoutMs, signal, maxOutputBytes: output, onOutput: request.onOutput,
      });
      this.#running.add(managed.result);
      void managed.result.then(() => this.#running.delete(managed.result));
      return managed;
    } finally {
      await profile.close();
    }
  }

  async close(reason?: unknown): Promise<void> {
    this.#controller.abort(reason);
    await Promise.allSettled(this.#running);
  }
}

function inside(parent: string, child: string): boolean {
  const value = relative(parent, child);
  return value === '' || (value !== '..' && !value.startsWith('..' + sep) && !isAbsolute(value));
}
