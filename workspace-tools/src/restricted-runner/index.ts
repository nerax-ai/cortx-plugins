import { access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { spawn } from 'node:child_process';
import { platform as hostPlatform } from 'node:os';
import { MacOsSeatbeltRunner } from './macos-seatbelt.js';
import { BWRAP, PRLIMIT, LinuxBubblewrapRunner, probeLinuxRunner } from './linux-bubblewrap.js';
import { WindowsRestrictedRunner } from './windows-restricted.js';
import type { RestrictedRunner, RestrictedRunnerPolicy, RestrictedRunnerSupport } from './types.js';

export type { RestrictedCommandRequest, RestrictedCommandResult, RestrictedProcess, RestrictedRunner, RestrictedRunnerPolicy, RestrictedRunnerSupport } from './types.js';

export interface DetectRestrictedRunnerSupportOptions {
  platform?: string;
  commandExists?: (command: string) => Promise<boolean>;
  seatbeltProbe?: () => Promise<boolean>;
}

export async function detectRestrictedRunnerSupport(
  options: DetectRestrictedRunnerSupportOptions = {},
): Promise<RestrictedRunnerSupport> {
  const platform = options.platform ?? hostPlatform();
  const commandExists = options.commandExists ?? executableExists;
  const architecture = process.arch;
  if (platform === 'darwin') {
    if (!(await commandExists('/usr/bin/sandbox-exec'))) {
      return unavailable('darwin', architecture, 'macOS sandbox-exec/Seatbelt is unavailable.');
    }
    if (!(await (options.seatbeltProbe ?? probeSeatbeltSupport)())) {
      return unavailable('darwin', architecture, 'macOS Seatbelt cannot create a restricted worker in this host environment.');
    }
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      return unavailable('darwin', architecture, 'Restricted workers refuse to run as root.');
    }
    return { platform: 'darwin', architecture, isolation: 'seatbelt', available: true };
  }
  if (platform === 'linux') {
    if (!(await commandExists(BWRAP))) return unavailable('linux', architecture, 'Linux bubblewrap is unavailable.');
    if (!(await commandExists(PRLIMIT))) return unavailable('linux', architecture, 'Linux prlimit resource limits are unavailable.');
    if (process.env.CORTX_VERIFY_LINUX_RUNNER !== '1') {
      return unavailable('linux', architecture, 'Linux restricted workers are disabled outside isolated acceptance runs.');
    }
    const reason = await probeLinuxRunner();
    return reason
      ? unavailable('linux', architecture, reason)
      : { platform: 'linux', architecture, isolation: 'bubblewrap-seccomp', available: true };
  }
  if (platform === 'win32') {
    return unavailable('win32', architecture, 'A native restricted token/AppContainer + Job Object adapter is required.');
  }
  return unavailable('unknown', architecture, `Unsupported restricted worker platform: ${platform}`);
}

let seatbeltSupport: Promise<boolean> | undefined;

function probeSeatbeltSupport(): Promise<boolean> {
  return seatbeltSupport ??= new Promise<boolean>((resolve) => {
    const child = spawn(
      '/usr/bin/sandbox-exec',
      ['-p', '(version 1)\n(allow default)', '/usr/bin/true'],
      { stdio: 'ignore', shell: false, windowsHide: true },
    );
    let settled = false;
    const finish = (available: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(available);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(false);
    }, 2_000);
    child.once('error', () => finish(false));
    child.once('close', (code) => finish(code === 0));
  });
}

export async function createRestrictedRunner(policy: RestrictedRunnerPolicy): Promise<RestrictedRunner> {
  const support = await detectRestrictedRunnerSupport();
  if (support.platform === 'darwin' && support.available) return new MacOsSeatbeltRunner(policy, support);
  if (support.platform === 'linux') return new LinuxBubblewrapRunner(policy, support);
  return new WindowsRestrictedRunner(policy, support);
}

async function executableExists(command: string): Promise<boolean> {
  if (command.includes('/')) {
    try { await access(command, constants.X_OK); return true; } catch { return false; }
  }
  const paths = (process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin').split(':');
  for (const path of paths) {
    try { await access(`${path}/${command}`, constants.X_OK); return true; } catch { /* continue */ }
  }
  return false;
}

function unavailable(platform: RestrictedRunnerSupport['platform'], architecture: string, reason: string): RestrictedRunnerSupport {
  return { platform, architecture, isolation: 'unavailable', available: false, reason };
}
