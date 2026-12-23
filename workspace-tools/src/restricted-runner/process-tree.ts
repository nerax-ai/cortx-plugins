import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import type { RestrictedCommandResult, RestrictedProcess } from './types.js';

interface RunningProcess {
  child: ChildProcess;
  closed: Promise<void>;
  isClosed(): boolean;
}

const TERMINATION_GRACE_MS = 1_000;

export async function spawnRestrictedProcess(input: {
  executable: string;
  args: string[];
  options: SpawnOptions;
  timeoutMs: number;
  signal?: AbortSignal;
  maxOutputBytes: number;
}): Promise<RestrictedCommandResult> {
  if (input.signal?.aborted) return { success: false, error: 'Command aborted.' };
  const process = await spawnManagedRestrictedProcess(input);
  return process.result;
}

export async function spawnManagedRestrictedProcess(input: {
  executable: string;
  args: string[];
  options: SpawnOptions;
  timeoutMs: number;
  signal?: AbortSignal;
  maxOutputBytes: number;
  onOutput?: (stream: 'stdout' | 'stderr', text: string) => void;
}): Promise<RestrictedProcess> {
  if (input.signal?.aborted) throw new Error('Command aborted.');
  const listeners = new Set<(stream: 'stdout' | 'stderr', text: string) => void>();
  if (input.onOutput) listeners.add(input.onOutput);
  let writeInput: (value: string) => void = () => { throw new Error('Restricted process is not running'); };
  let cancelProcess: (reason?: unknown) => Promise<void> = async () => {};
  let pid: number | undefined;
  const result = new Promise<RestrictedCommandResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let terminating: 'aborted' | 'timeout' | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running: RunningProcess | undefined;
    let truncated = false;
    let remaining = input.maxOutputBytes;
    const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
    let emitted = 0;

    const append = (stream: 'stdout' | 'stderr', current: string, chunk: Buffer): string => {
      const allowed = chunk.subarray(0, remaining);
      remaining -= allowed.length;
      if (allowed.length < chunk.length) truncated = true;
      if (!allowed.length) return current;
      // Decode separately across chunks. Never flush an incomplete final code point.
      let text = decoders[stream].decode(allowed, { stream: true });
      if (!text) return current;
      if (emitted + Buffer.byteLength(text) > input.maxOutputBytes) {
        text = new TextDecoder().decode(Buffer.from(text).subarray(0, input.maxOutputBytes - emitted), { stream: true });
        truncated = true;
      }
      emitted += Buffer.byteLength(text);
      if (!text) return current;
      for (const listener of listeners) listener(stream, text);
      return current + text;
    };
    const complete = (result: RestrictedCommandResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      input.signal?.removeEventListener('abort', abort);
      if (truncated) {
        const suffix = '\n[output truncated at the restricted worker limit]';
        if (result.output) result.output += suffix;
        else if (result.error) result.error += suffix;
      }
      resolve(result);
    };
    const abort = () => terminate('aborted');
    const terminate = (reason: 'aborted' | 'timeout') => {
      if (settled || terminating) return;
      terminating = reason;
      if (!running) return complete(reasonResult(reason, input.timeoutMs));
      void terminateProcessTree(running)
        .then(() => complete(reasonResult(reason, input.timeoutMs)))
        .catch(() => complete({ success: false, error: 'Restricted worker process-tree cleanup is stuck.' }));
    };
    cancelProcess = async () => {
      terminate('aborted');
      await result;
    };

    try {
      const child = spawn(input.executable, input.args, { ...input.options, shell: false, windowsHide: true, detached: process.platform !== 'win32' });
      pid = child.pid;
      let closed = false;
      let resolveClosed!: () => void;
      const closedPromise = new Promise<void>((done) => { resolveClosed = done; });
      running = { child, closed: closedPromise, isClosed: () => closed };
      child.stdin?.on('error', () => { /* stdin can close between a write and child exit. */ });
      child.stdout?.on('data', (chunk: Buffer) => { stdout = append('stdout', stdout, chunk); });
      child.stderr?.on('data', (chunk: Buffer) => { stderr = append('stderr', stderr, chunk); });
      writeInput = (value) => {
        if (settled || child.stdin?.destroyed || !child.stdin?.writable) throw new Error('Restricted process input is unavailable');
        child.stdin.write(value);
      };
      child.once('error', () => { if (!terminating) complete({ success: false, error: 'Failed to start the restricted worker.' }); });
      child.once('close', (code, signal) => {
        closed = true;
        resolveClosed();
        if (terminating) return;
        void completeAfterNaturalExit(running!, code, signal, stdout, stderr)
          .then(complete)
          .catch(() => complete({ success: false, error: 'Restricted worker process-tree cleanup is stuck.' }));
      });
      input.signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => terminate('timeout'), input.timeoutMs);
      if (input.signal?.aborted) terminate('aborted');
    } catch {
      complete({ success: false, error: 'Failed to start the restricted worker.' });
    }
  });
  return {
    get pid() { return pid; },
    result,
    setOutputListener(listener) { listeners.add(listener); },
    write(value) { writeInput(value); },
    cancel(reason) { return cancelProcess(reason); },
  };
}

async function completeAfterNaturalExit(
  running: RunningProcess,
  code: number | null,
  signal: NodeJS.Signals | null,
  stdout: string,
  stderr: string,
): Promise<RestrictedCommandResult> {
  const pid = running.child.pid;
  if (pid && alive(pid)) await terminateProcessTree(running);
  const combined = [stdout, stderr].filter(Boolean).join('\n').trim();
  if (code === 0) return { success: true, output: combined || '(no output)', exitCode: 0 };
  return {
    success: false,
    error: combined || (signal ? `Command terminated by ${signal}.` : `Command exited with code ${code ?? 'unknown'}`),
    exitCode: code ?? undefined,
  };
}

function reasonResult(reason: 'aborted' | 'timeout', timeoutMs: number): RestrictedCommandResult {
  return reason === 'aborted'
    ? { success: false, error: 'Command aborted.' }
    : { success: false, error: `Command timed out after ${timeoutMs / 1_000} seconds.` };
}

async function terminateProcessTree(running: RunningProcess): Promise<void> {
  const pid = running.child.pid;
  if (!pid) return running.closed;
  if (process.platform === 'win32') {
    await taskkill(pid, false);
    if (await waitForExit(pid, running)) return;
    await taskkill(pid, true);
  } else {
    signalGroup(pid, 'SIGTERM', running.child);
    if (await waitForExit(pid, running)) return;
    signalGroup(pid, 'SIGKILL', running.child);
  }
  if (!(await waitForExit(pid, running))) throw new Error('process tree still alive');
}

function signalGroup(pid: number, signal: NodeJS.Signals, child: ChildProcess): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as { code?: string }).code !== 'ESRCH') child.kill(signal);
  }
}

async function taskkill(pid: number, force: boolean): Promise<void> {
  await new Promise<void>((resolve) => {
    const child = spawn('taskkill', ['/pid', String(pid), '/t', ...(force ? ['/f'] : [])], { stdio: 'ignore', windowsHide: true });
    child.once('error', () => resolve());
    child.once('close', () => resolve());
  });
}

async function waitForExit(pid: number, running: RunningProcess): Promise<boolean> {
  const deadline = Date.now() + TERMINATION_GRACE_MS;
  while (Date.now() < deadline) {
    if (running.isClosed() && !alive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return running.isClosed() && !alive(pid);
}

function alive(pid: number): boolean {
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code !== 'ESRCH';
  }
}
