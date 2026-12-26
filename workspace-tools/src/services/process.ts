import type { BrowserPreviewEndpoint, PortableProcessOutputChunk, WorkspaceProcessState } from '@cortx-ai/sdk';
import type { RestrictedProcess, RestrictedRunner } from '../restricted-runner/index.js';
import { appendFileSync, createReadStream, mkdtempSync, rmSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

interface ManagedProcessRecord {
  processId: string;
  generation: number;
  revision: number;
  state: WorkspaceProcessState;
  startedAt: number;
  completedAt?: number;
  exitCode?: number;
  nextSequence: number;
  chunks: PortableProcessOutputChunk[];
  process: RestrictedProcess;
  archivePath: string;
}

interface ProcessCommandReceipt {
  kind: 'start' | 'input' | 'cancel';
  payloadHash: string;
  result: Awaited<ReturnType<WorkspaceProcessService['read']>>;
}

export interface WorkspaceProcessServiceOptions {
  maxLiveChunks?: number;
  now?: () => number;
}

export class WorkspaceProcessService {
  readonly #runner: RestrictedRunner;
  readonly #maxLiveChunks: number;
  readonly #now: () => number;
  readonly #records = new Map<string, ManagedProcessRecord>();
  readonly #commands = new Map<string, ProcessCommandReceipt>();
  readonly #archiveRoot = mkdtempSync(join(tmpdir(), 'cortx-process-archive-'));

  constructor(runner: RestrictedRunner, options: WorkspaceProcessServiceOptions = {}) {
    this.#runner = runner;
    this.#maxLiveChunks = Math.max(1, Math.min(options.maxLiveChunks ?? 256, 4_096));
    this.#now = options.now ?? Date.now;
  }

  async start(input: { processId: string; commandId: string; command: string; timeoutMs: number; signal?: AbortSignal }) {
    const processId = managedProcessId(input.processId);
    const replay = this.#replay(input.commandId, 'start', {
      processId,
      command: input.command,
      timeoutMs: input.timeoutMs,
    });
    if (replay) return replay;
    if (!this.#runner.start) throw new Error('Managed process capability requires the version-locked restricted worker');
    if (this.#records.has(processId)) throw new Error('Managed process identity already exists');
    let record: ManagedProcessRecord | undefined;
    const pending: Array<{ stream: 'stdout' | 'stderr'; text: string }> = [];
    const append = (stream: 'stdout' | 'stderr', text: string) => {
      if (!text) return;
      if (!record) {
        pending.push({ stream, text });
        return;
      }
      record.chunks.push({ sequence: record.nextSequence++, stream, text, timestamp: this.#now() });
      appendFileSync(record.archivePath, `${JSON.stringify(record.chunks.at(-1))}\n`, { encoding: 'utf8', mode: 0o600 });
      while (record.chunks.length > this.#maxLiveChunks) record.chunks.shift();
      record.revision += 1;
    };
    const process = await this.#runner.start({ ...input, onOutput: append });
    record = {
      processId,
      generation: 1,
      revision: 1,
      state: 'running',
      startedAt: this.#now(),
      nextSequence: 1,
      chunks: [],
      process,
      archivePath: join(this.#archiveRoot, `${processId}.ndjson`),
    };
    process.setOutputListener(append);
    this.#records.set(processId, record);
    for (const chunk of pending.splice(0)) append(chunk.stream, chunk.text);
    void process.result.then((result) => {
      const current = this.#records.get(processId);
      if (!current) return;
      current.completedAt = this.#now();
      current.exitCode = result.exitCode;
      current.state = result.success ? 'exited' : current.state === 'cancelled' ? 'cancelled' : 'failed';
      if (result.error) append('stderr', `${result.error}\n`);
      current.revision += 1;
    });
    const result = await this.#snapshot(record, 0, this.#maxLiveChunks);
    this.#remember(input.commandId, 'start', {
      processId,
      command: input.command,
      timeoutMs: input.timeoutMs,
    }, result);
    return result;
  }

  async read(processId: string, input: { after?: number; limit?: number; generation?: number } = {}) {
    const record = this.#record(processId);
    if (input.generation !== undefined && input.generation !== record.generation) {
      return { ...(await this.#snapshot(record, input.after ?? 0, input.limit)), gap: { after: input.after ?? 0, earliestAvailable: this.#earliest(record) } };
    }
    return this.#snapshot(record, input.after ?? 0, input.limit);
  }

  async input(processId: string, value: string, options: { commandId: string }) {
    const replay = this.#replay(options.commandId, 'input', { processId, value });
    if (replay) return replay;
    const record = this.#record(processId);
    if (record.state !== 'running') throw new Error(`Process input is unavailable while ${record.state}`);
    await record.process.write(value);
    record.revision += 1;
    const result = await this.#snapshot(record, Math.max(0, record.nextSequence - 1), 1);
    this.#remember(options.commandId, 'input', { processId, value }, result);
    return result;
  }

  async cancel(processId: string, options: { commandId: string }) {
    const replay = this.#replay(options.commandId, 'cancel', { processId });
    if (replay) return replay;
    const record = this.#record(processId);
    if (record.state === 'running' || record.state === 'starting') {
      record.state = 'cancelled';
      record.revision += 1;
      await record.process.cancel(new Error('Operation cancelled'));
      record.completedAt ??= this.#now();
    }
    const result = await this.#snapshot(record, Math.max(0, record.nextSequence - 1), 1);
    this.#remember(options.commandId, 'cancel', { processId }, result);
    return result;
  }

  async assertOwnsLoopbackEndpoint(processId: string, endpoint: BrowserPreviewEndpoint): Promise<void> {
    const record = this.#record(processId);
    const processGroupId = record.process.pid;
    if (process.platform !== 'darwin' || !processGroupId) {
      throw new Error('Loopback listener ownership cannot be proven on this platform');
    }
    const listeners = await listeningProcesses(endpoint);
    for (const listener of listeners) {
      if (await processGroup(listener) === processGroupId) return;
    }
    throw new Error('Loopback listener is not owned by the requested restricted process tree');
  }

  async close(reason?: unknown): Promise<void> {
    await Promise.allSettled([...this.#records.values()]
      .filter((record) => record.state === 'running' || record.state === 'starting')
      .map((record) => record.process.cancel(reason)));
    this.#records.clear();
    this.#commands.clear();
    rmSync(this.#archiveRoot, { recursive: true, force: true });
  }

  async #snapshot(record: ManagedProcessRecord, after: number, limit = 256) {
    const earliestSequence = this.#earliest(record);
    const boundedLimit = Math.max(1, Math.min(limit ?? 256, 1_000));
    const chunks = record.chunks.filter((chunk) => chunk.sequence > after).slice(0, boundedLimit);
    const gap = after < earliestSequence - 1 ? { after, earliestAvailable: earliestSequence } : undefined;
    const archivePage = gap ? await readArchivePage(record.archivePath, after, earliestSequence, boundedLimit) : undefined;
    return {
      processId: record.processId,
      generation: record.generation,
      revision: record.revision,
      state: record.state,
      startedAt: record.startedAt,
      ...(record.completedAt === undefined ? {} : { completedAt: record.completedAt }),
      ...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }),
      earliestSequence,
      nextSequence: record.nextSequence,
      chunks: chunks.map((chunk) => ({ ...chunk })),
      ...(gap ? { gap, archivePage } : {}),
    };
  }

  #earliest(record: ManagedProcessRecord): number {
    return record.chunks[0]?.sequence ?? record.nextSequence;
  }

  #record(processId: string): ManagedProcessRecord {
    const record = this.#records.get(managedProcessId(processId));
    if (!record) throw new Error('Managed process does not exist');
    return record;
  }

  #replay(
    commandId: string,
    kind: ProcessCommandReceipt['kind'],
    payload: unknown,
  ): ProcessCommandReceipt['result'] | undefined {
    const receipt = this.#commands.get(commandId);
    if (!receipt) return undefined;
    if (receipt.kind !== kind || receipt.payloadHash !== payloadHash(payload)) {
      throw new Error('commandId conflicts with a different managed process effect');
    }
    return structuredClone(receipt.result);
  }

  #remember(
    commandId: string,
    kind: ProcessCommandReceipt['kind'],
    payload: unknown,
    result: ProcessCommandReceipt['result'],
  ): void {
    this.#commands.set(commandId, { kind, payloadHash: payloadHash(payload), result: structuredClone(result) });
  }
}

function managedProcessId(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(value)) {
    throw new Error('Managed processId must be a bounded portable identity');
  }
  return value;
}

const execFileAsync = promisify(execFile);

async function listeningProcesses(endpoint: BrowserPreviewEndpoint): Promise<number[]> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync('/usr/sbin/lsof', [
      '-nP', '-iTCP:' + String(endpoint.port), '-sTCP:LISTEN', '-Fpn',
    ], { encoding: 'utf8', maxBuffer: 1024 * 1024 }));
  } catch (error) {
    const output = (error as { stdout?: string }).stdout;
    if (!output) return [];
    stdout = output;
  }
  const records: Array<{ pid?: number; name?: string }> = [];
  for (const line of stdout.split('\n')) {
    if (line.startsWith('p')) records.push({ pid: Number(line.slice(1)) });
    else if (line.startsWith('n') && records.length) records.at(-1)!.name = line.slice(1);
  }
  const address = endpoint.address === '::1' ? '[::1]' : endpoint.address;
  return records
    .filter((record) => record.pid && record.name?.includes(`${address}:${endpoint.port}`))
    .map((record) => record.pid!);
}

async function processGroup(pid: number): Promise<number | undefined> {
  try {
    const { stdout } = await execFileAsync('/bin/ps', ['-o', 'pgid=', '-p', String(pid)], {
      encoding: 'utf8', maxBuffer: 64 * 1024,
    });
    const value = Number(stdout.trim());
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

function payloadHash(value: unknown): string {
  return createHash('sha256').update(stableJson(value)).digest('hex');
}

function stableJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  return `{${Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`).join(',')}}`;
}

async function readArchivePage(path: string, after: number, before: number, limit: number) {
  const chunks: PortableProcessOutputChunk[] = [];
  let hasMore = false;
  const lines = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line) continue;
      const chunk = JSON.parse(line) as PortableProcessOutputChunk;
      if (chunk.sequence <= after) continue;
      if (chunk.sequence >= before) break;
      if (chunks.length >= limit) { hasMore = true; break; }
      chunks.push(chunk);
    }
  } finally {
    lines.close();
  }
  return {
    chunks,
    ...(hasMore && chunks.length ? { nextAfter: chunks.at(-1)!.sequence } : {}),
    complete: !hasMore,
  };
}
