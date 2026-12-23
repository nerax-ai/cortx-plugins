import { describe, expect, test } from 'bun:test';
import type { RestrictedProcess, RestrictedRunner } from '../src/restricted-runner';
import { WorkspaceProcessService } from '../src/services/process';

describe('workspace managed process service', () => {
  test('streams bounded output, accepts input and cancels the owned process tree', async () => {
    const process = fakeProcess();
    const runner: RestrictedRunner = {
      support: { platform: 'darwin', architecture: 'test', isolation: 'seatbelt', available: true },
      async run() { return { success: true, exitCode: 0 }; },
      async start(request) {
        queueMicrotask(() => request.onOutput?.('stdout', 'ready\n'));
        return process;
      },
      close() {},
    };
    const service = new WorkspaceProcessService(runner, { maxLiveChunks: 1 });
    const started = await service.start({ processId: 'provider-operation-1-attempt-1', commandId: 'start-1', command: 'dev', timeoutMs: 1_000 });
    await Bun.sleep(0);
    process.emit('stderr', 'warn\n');

    const snapshot = await service.read(started.processId, { after: 0, limit: 10 });
    expect(snapshot).toMatchObject({
      generation: 1,
      state: 'running',
      earliestSequence: 2,
      nextSequence: 3,
      gap: { after: 0, earliestAvailable: 2 },
      chunks: [{ sequence: 2, stream: 'stderr', text: 'warn\n' }],
      archivePage: { chunks: [{ sequence: 1, stream: 'stdout', text: 'ready\n' }], complete: true },
    });
    await service.input(started.processId, 'q', { commandId: 'input-1' });
    expect(process.inputs).toEqual(['q']);
    await service.cancel(started.processId, { commandId: 'cancel-1' });
    expect(process.cancelled).toBe(true);
  });

  test('deduplicates provider effects by command identity and rejects payload conflicts', async () => {
    const process = fakeProcess();
    let starts = 0;
    const runner: RestrictedRunner = {
      support: { platform: 'darwin', architecture: 'test', isolation: 'seatbelt', available: true },
      async run() { return { success: true, exitCode: 0 }; },
      async start() { starts += 1; return process; },
      close() {},
    };
    const service = new WorkspaceProcessService(runner);
    const request = { processId: 'provider-operation-1-attempt-1', commandId: 'start-replay', command: 'dev', timeoutMs: 1_000 };
    const first = await service.start(request);
    expect(await service.start(request)).toEqual(first);
    expect(starts).toBe(1);
    await expect(service.start({ ...request, command: 'different' })).rejects.toThrow(/commandId|conflict/i);

    await service.input(first.processId, 'q', { commandId: 'input-replay' });
    await service.input(first.processId, 'q', { commandId: 'input-replay' });
    expect(process.inputs).toEqual(['q']);
    await expect(service.input(first.processId, 'different', { commandId: 'input-replay' })).rejects.toThrow(/commandId|conflict/i);

    await service.cancel(first.processId, { commandId: 'cancel-replay' });
    await service.cancel(first.processId, { commandId: 'cancel-replay' });
    expect(process.cancelCalls).toBe(1);
  });

  test('rejects managed process identities that could escape the private archive root', async () => {
    const process = fakeProcess();
    const runner: RestrictedRunner = {
      support: { platform: 'darwin', architecture: 'test', isolation: 'seatbelt', available: true },
      async run() { return { success: true, exitCode: 0 }; },
      async start() { return process; },
      close() {},
    };
    const service = new WorkspaceProcessService(runner);
    await expect(service.start({
      processId: '../archive-escape', commandId: 'unsafe-start', command: 'dev', timeoutMs: 1_000,
    })).rejects.toThrow(/processId|identity/i);
  });
});

function fakeProcess(): RestrictedProcess & { inputs: string[]; cancelled: boolean; cancelCalls: number; emit(stream: 'stdout' | 'stderr', text: string): void } {
  let onOutput: ((stream: 'stdout' | 'stderr', text: string) => void) | undefined;
  let resolveResult!: (value: { success: boolean; exitCode: number }) => void;
  const result = new Promise<{ success: boolean; exitCode: number }>((resolve) => { resolveResult = resolve; });
  return {
    pid: 42,
    inputs: [],
    cancelled: false,
    cancelCalls: 0,
    result,
    setOutputListener(listener) { onOutput = listener; },
    emit(stream, text) { onOutput?.(stream, text); },
    write(input) { this.inputs.push(input); },
    async cancel() { this.cancelled = true; this.cancelCalls += 1; resolveResult({ success: false, exitCode: 130 }); },
  };
}
