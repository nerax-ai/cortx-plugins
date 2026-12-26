import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open, type FileHandle } from 'node:fs/promises';
import type { ToolContext, WorkspaceProviderBoundary } from '@cortx-ai/sdk';
import type { RestrictedRunner } from '../src/restricted-runner/index.js';
import { createProviderBoundary, workspaceServicePolicy } from '../src/services/policy.js';
import { WorkspaceToolsProvider } from '../src/services/provider.js';
import { WorkspaceFileService } from '../src/services/files.js';
import { createWriteTool } from '../src/write.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('U7 real workspace provider', () => {
  test.skipIf(!['darwin', 'linux'].includes(process.platform))('two providers serialize same-revision saves so the first admitted write wins', async () => {
    const root = tempRoot('provider-race');
    writeFileSync(join(root, 'file.txt'), 'original');
    const a = await createProvider(root), b = await createProvider(root);
    const context = requestContext(a.boundary);
    const expectedRevision = (await a.provider.inspectPath({ ...context, path: 'file.txt' })).revision;
    const hold = await holdFirstWrite(join(root, 'file.txt'));
    const first = a.provider.writeArtifact({ ...context, path: 'file.txt', mediaType: 'text/plain', contentBase64: Buffer.from('first').toString('base64'), expectedRevision });
    const pending: Promise<unknown>[] = [first];
    try {
      await hold.entered;
      const second = b.provider.writeArtifact({ ...context, path: 'file.txt', mediaType: 'text/plain', contentBase64: Buffer.from('second').toString('base64'), expectedRevision });
      pending.push(second);
      const outcome = second.then(() => 'saved', (error: unknown) => error);
      await Bun.sleep(25);
      expect(hold.writes()).toBe(1);
      hold.release();
      await expect(first).resolves.toMatchObject({ bytesWritten: 5 });
      expect(await outcome).toMatchObject({ code: 'revision_conflict' });
      expect(readFileSync(join(root, 'file.txt'), 'utf8')).toBe('first');
    } finally { hold.release(); await Promise.allSettled(pending); hold.restore(); await a.provider.close(); await b.provider.close(); }
  });

  test.skipIf(!['darwin', 'linux'].includes(process.platform))('Agent tools and provider text saves use one queue and preserve the last write', async () => {
    const root = tempRoot('tool-provider-race');
    writeFileSync(join(root, 'file.txt'), 'original');
    const { provider, boundary } = await createProvider(root);
    const context = requestContext(boundary);
    const hold = await holdFirstWrite(join(root, 'file.txt'));
    const tool = createWriteTool(root);
    const first = tool.execute({ path: 'file.txt', content: 'tool' }, { sessionId: 'queue-test', toolCallId: 'write', workingDirectory: root, logger: {} as ToolContext['logger'] });
    const pending: Promise<unknown>[] = [first];
    try {
      await hold.entered;
      pending.push(provider.writeText({ ...context, path: 'file.txt', content: 'provider' }));
      await Bun.sleep(25);
      expect(hold.writes()).toBe(1);
      hold.release();
      const [toolResult, result] = await Promise.all(pending);
      expect(toolResult).toMatchObject({ success: true });
      expect(result).toMatchObject({ bytesWritten: 8 });
      expect(readFileSync(join(root, 'file.txt'), 'utf8')).toBe('provider');
    } finally { hold.release(); await Promise.allSettled(pending); hold.restore(); await provider.close(); }
  });

  test.skipIf(!['darwin', 'linux'].includes(process.platform))('move, trash and directory creation wait for the preceding save', async () => {
    const root = tempRoot('mutation-queue');
    writeFileSync(join(root, 'file.txt'), 'original');
    const { provider, boundary } = await createProvider(root);
    const context = requestContext(boundary);
    const expectedRevision = (await provider.inspectPath({ ...context, path: 'file.txt' })).revision;
    const hold = await holdFirstWrite(join(root, 'file.txt'));
    const first = provider.writeArtifact({ ...context, path: 'file.txt', mediaType: 'text/plain', contentBase64: Buffer.from('saved').toString('base64') });
    const pending: Promise<unknown>[] = [first];
    let completed = 0;
    try {
      await hold.entered;
      const moved = provider.movePath({ ...context, path: 'file.txt', destination: 'moved.txt', expectedRevision }).then((value) => { completed++; return value; }, (error: unknown) => { completed++; return error; });
      const trashed = provider.trashPath({ ...context, path: 'file.txt', expectedRevision }).then((value) => { completed++; return value; }, (error: unknown) => { completed++; return error; });
      const directory = provider.createDirectory({ ...context, path: 'queued-directory' }).then((value) => { completed++; return value; });
      pending.push(moved, trashed, directory);
      await Bun.sleep(25);
      expect(completed).toBe(0);
      expect(existsSync(join(root, 'queued-directory'))).toBe(false);
      hold.release();
      await first;
      expect(await moved).toMatchObject({ code: 'revision_conflict' });
      expect(await trashed).toMatchObject({ code: 'revision_conflict' });
      await directory;
      expect(readFileSync(join(root, 'file.txt'), 'utf8')).toBe('saved');
    } finally { hold.release(); await Promise.allSettled(pending); hold.restore(); await provider.close(); }
  });

  test.skipIf(!['darwin', 'linux'].includes(process.platform))('cancelled queued work has no side effects and does not poison later work', async () => {
    const root = tempRoot('queued-cancellation');
    writeFileSync(join(root, 'file.txt'), 'original');
    const { provider, boundary } = await createProvider(root);
    const context = requestContext(boundary);
    const hold = await holdFirstWrite(join(root, 'file.txt'));
    const first = provider.writeText({ ...context, path: 'file.txt', content: 'first' });
    const pending: Promise<unknown>[] = [first];
    const controller = new AbortController();
    try {
      await hold.entered;
      const cancelled = provider.writeText({ ...context, path: 'cancelled.txt', content: 'must not appear', signal: controller.signal }).catch((error: unknown) => error);
      pending.push(cancelled);
      await Bun.sleep(25);
      expect(existsSync(join(root, 'cancelled.txt'))).toBe(false);
      controller.abort(new Error('fixture-private-reason'));
      const next = provider.writeText({ ...context, path: 'next.txt', content: 'next' });
      pending.push(next);
      hold.release();
      expect(await cancelled).toMatchObject({ name: 'AbortError', message: 'Tool operation aborted' });
      await Promise.all([first, next]);
      expect(existsSync(join(root, 'cancelled.txt'))).toBe(false);
      expect(readFileSync(join(root, 'next.txt'), 'utf8')).toBe('next');
    } finally { hold.release(); await Promise.allSettled(pending); hold.restore(); await provider.close(); }
  });

  test.skipIf(!['darwin', 'linux'].includes(process.platform))('provider text save returns its own commit revision without a second inspect', async () => {
    const root = tempRoot('save-result');
    const { provider, boundary } = await createProvider(root);
    const context = requestContext(boundary);
    const inspect = spyOn(WorkspaceFileService.prototype, 'inspect').mockRejectedValue(new Error('post-save inspect must not run'));
    let result: Awaited<ReturnType<typeof provider.writeText>>;
    try { result = await provider.writeText({ ...context, path: 'file.txt', content: 'saved' }); }
    finally { inspect.mockRestore(); await provider.close(); }
    expect(result.bytesWritten).toBe(5);
    expect(typeof result.revision).toBe('string');
    expect(result.revision).toBe((await new WorkspaceFileService(root, workspaceServicePolicy(root)).inspect('file.txt')).revision);
  });

  test.skipIf(!['darwin', 'linux'].includes(process.platform))('conditional artifact saves never create a missing target from a diagnostic revision', async () => {
    const root = tempRoot('conditional-artifact');
    const { provider, boundary } = await createProvider(root);
    const context = requestContext(boundary);
    try {
      for (const expectedRevision of ['missing', '', 'arbitrary-revision']) {
        await expect(provider.writeArtifact!({
          ...context, path: 'absent.txt', mediaType: 'text/plain', contentBase64: Buffer.from('must not create').toString('base64'), expectedRevision,
        })).rejects.toMatchObject({ code: 'revision_conflict', retryable: true, details: { expectedRevision, currentRevision: 'missing' } });
        expect(existsSync(join(root, 'absent.txt'))).toBe(false);
      }
      await provider.writeArtifact!({ ...context, path: 'absent.txt', mediaType: 'text/plain', contentBase64: Buffer.from('allowed creation').toString('base64') });
      expect(readFileSync(join(root, 'absent.txt'), 'utf8')).toBe('allowed creation');
    } finally { await provider.close(); }
  });

  test('supports metadata, directory creation, binary upload, revisioned move and recoverable trash', async () => {
    const root = tempRoot('crud');
    writeFileSync(join(root, 'source.txt'), 'source');
    const { provider, boundary } = await createProvider(root);
    const context = requestContext(boundary);

    const source = await provider.inspectPath!({ ...context, path: 'source.txt' });
    expect(source).toMatchObject({
      path: 'source.txt',
      kind: 'file',
      size: 6,
      revision: expect.any(String),
      provenance: { source: 'workspace-file', trust: 'untrusted', path: 'source.txt', commandId: context.commandId },
    });

    const created = await provider.createDirectory!({ ...context, path: 'assets' });
    expect(created).toMatchObject({ revision: expect.any(String), provenance: { path: 'assets' } });
    expect(await provider.inspectPath!({ ...context, path: 'assets' })).toMatchObject({ kind: 'directory' });

    const bytes = Uint8Array.from([0, 255, 1, 128, 13, 10]);
    const uploaded = await provider.writeArtifact!({
      ...context,
      path: 'assets/blob.bin',
      mediaType: 'application/octet-stream',
      contentBase64: Buffer.from(bytes).toString('base64'),
    });
    const uploadRevision = uploaded.revision;
    expect(uploaded.bytesWritten).toBe(bytes.byteLength);
    expect(typeof uploadRevision).toBe('string');
    const downloaded = await provider.readArtifact({ ...context, path: 'assets/blob.bin' });
    expect(downloaded).toMatchObject({
      encoding: 'base64',
      mediaType: 'application/octet-stream',
      size: bytes.byteLength,
      revision: uploadRevision,
    });
    expect(Buffer.from(downloaded.content, 'base64')).toEqual(Buffer.from(bytes));

    const moved = await provider.movePath!({
      ...context,
      path: 'assets/blob.bin',
      destination: 'blob.bin',
      expectedRevision: uploadRevision,
    });
    const movedRevision = moved.revision;
    expect(moved).toMatchObject({ path: 'blob.bin', provenance: { path: 'blob.bin' } });
    expect(typeof movedRevision).toBe('string');
    expect(existsSync(join(root, 'assets', 'blob.bin'))).toBe(false);
    expect(readFileSync(join(root, 'blob.bin'))).toEqual(Buffer.from(bytes));

    await provider.writeArtifact!({
      ...context,
      path: 'blob.bin',
      mediaType: 'application/octet-stream',
      contentBase64: Buffer.from('changed').toString('base64'),
      expectedRevision: movedRevision,
    });
    await expect(provider.movePath!({
      ...context,
      path: 'blob.bin',
      destination: 'stale.bin',
      expectedRevision: movedRevision,
    })).rejects.toMatchObject({ code: 'revision_conflict', retryable: true });
    expect(existsSync(join(root, 'stale.bin'))).toBe(false);

    const current = await provider.inspectPath!({ ...context, path: 'blob.bin' });
    const trashed = await provider.trashPath!({
      ...context,
      path: 'blob.bin',
      expectedRevision: current.revision,
    });
    expect(trashed).toMatchObject({ trashId: expect.any(String), provenance: { source: 'workspace-file', path: 'blob.bin' } });
    expect(existsSync(join(root, 'blob.bin'))).toBe(false);
    expect(existsSync(join(root, '.cortx-trash'))).toBe(true);
    await expect(provider.listDirectory({ ...context, path: '.cortx-trash' })).rejects.toMatchObject({
      code: 'workspace_path_denied',
    });

    await provider.close();
  });

  test('fails closed for product storage, symlink escapes and aborted mutations', async () => {
    const root = tempRoot('security');
    const outside = tempRoot('outside');
    mkdirSync(join(root, '.cortx'));
    writeFileSync(join(root, '.cortx', 'state.json'), 'product-state');
    writeFileSync(join(root, 'safe.txt'), 'safe');
    writeFileSync(join(root, 'existing.txt'), 'existing');
    writeFileSync(join(outside, 'outside.txt'), 'outside');
    symlinkSync(outside, join(root, 'outside-link'));
    symlinkSync(join(outside, 'outside.txt'), join(root, 'outside-file'));
    const { provider, boundary } = await createProvider(root);
    const context = requestContext(boundary);

    const rootPage = await provider.listDirectory({ ...context, path: '' });
    expect(rootPage.entries.map((entry) => entry.path)).toContain('safe.txt');
    expect(rootPage.entries.map((entry) => entry.path)).not.toContain('.cortx');
    expect(rootPage.entries.map((entry) => entry.path)).not.toContain('outside-link');
    expect(rootPage.entries.map((entry) => entry.path)).not.toContain('outside-file');
    await expect(provider.inspectPath!({ ...context, path: '.cortx/state.json' })).rejects.toMatchObject({ code: 'workspace_path_denied' });
    await expect(provider.createDirectory!({ ...context, path: '.cortx/new' })).rejects.toMatchObject({ code: 'workspace_path_denied' });
    await expect(provider.writeArtifact!({
      ...context,
      path: '.cortx/payload.bin',
      mediaType: 'application/octet-stream',
      contentBase64: 'AA==',
    })).rejects.toMatchObject({ code: 'workspace_path_denied' });
    await expect(provider.movePath!({
      ...context,
      path: '.cortx/state.json',
      destination: 'leaked-state.json',
    })).rejects.toMatchObject({ code: 'workspace_path_denied' });
    await expect(provider.trashPath!({
      ...context,
      path: '.cortx/state.json',
    })).rejects.toMatchObject({ code: 'workspace_path_denied' });
    expect(readFileSync(join(root, '.cortx', 'state.json'), 'utf8')).toBe('product-state');
    expect(existsSync(join(root, 'leaked-state.json'))).toBe(false);

    const safeRevision = (await provider.inspectPath!({ ...context, path: 'safe.txt' })).revision;
    await expect(provider.movePath!({
      ...context,
      path: 'safe.txt',
      destination: 'existing.txt',
      expectedRevision: safeRevision,
    })).rejects.toThrow(/without replacing/i);
    expect(readFileSync(join(root, 'safe.txt'), 'utf8')).toBe('safe');
    expect(readFileSync(join(root, 'existing.txt'), 'utf8')).toBe('existing');

    await expect(provider.inspectPath!({ ...context, path: 'outside-file' })).rejects.toMatchObject({ code: 'workspace_path_outside_root' });
    await expect(provider.movePath!({
      ...context,
      path: 'safe.txt',
      destination: 'outside-link/moved.txt',
      expectedRevision: safeRevision,
    })).rejects.toMatchObject({ code: 'workspace_path_outside_root' });
    expect(existsSync(join(outside, 'moved.txt'))).toBe(false);
    expect(readFileSync(join(root, 'safe.txt'), 'utf8')).toBe('safe');

    const aborted = new AbortController();
    aborted.abort(new Error('cancelled'));
    await expect(provider.createDirectory!({ ...context, path: 'cancelled', signal: aborted.signal })).rejects.toThrow('aborted');
    expect(existsSync(join(root, 'cancelled'))).toBe(false);

    await provider.close();
  });

  test('bounds provider reads and searches only bounded UTF-8 file prefixes', async () => {
    const root = tempRoot('bounded-reads');
    writeFileSync(join(root, 'text.txt'), '0123456789');
    writeFileSync(join(root, 'binary.bin'), Buffer.from([0, 110, 101, 101, 100, 108, 101]));
    writeFileSync(join(root, 'small.txt'), 'visible needle');
    writeFileSync(join(root, 'second.txt'), 'second needle');
    writeFileSync(join(root, 'large.txt'), `${'x'.repeat(1024 * 1024 + 16)}needle`);
    const { provider, boundary } = await createProvider(root);
    const context = requestContext(boundary);

    const text = await provider.readText({ ...context, path: 'text.txt', maxBytes: 4 });
    expect(text).toMatchObject({ content: '0123', size: 10, truncated: true });

    const artifact = await provider.readArtifact({ ...context, path: 'text.txt', maxBytes: 3 });
    expect(artifact).toMatchObject({
      content: Buffer.from('012').toString('base64'),
      encoding: 'base64',
      size: 10,
      truncated: true,
    });

    const search = await provider.search({ ...context, pattern: 'needle', limit: 10 });
    expect(search.matches.map((match) => match.path).sort()).toEqual(['second.txt', 'small.txt']);
    const limited = await provider.search({ ...context, pattern: 'needle', limit: 1 });
    expect(limited.matches).toHaveLength(1);

    await provider.close();
  });
});

async function holdFirstWrite(path: string) {
  const handle = await open(path, 'r+');
  type BinaryWrite = (this: FileHandle, bytes: Uint8Array, offset: number, length: number, position: number) => Promise<{ bytesWritten: number; buffer: Uint8Array }>;
  const prototype = Object.getPrototypeOf(handle) as FileHandle;
  await handle.close();
  const original = prototype.write as BinaryWrite;
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let writes = 0;
  const gate = spyOn(prototype as unknown as { write: BinaryWrite }, 'write').mockImplementation(async function (this: FileHandle, bytes, offset, length, position) {
    writes++;
    if (writes === 1) { entered.resolve(); await release.promise; }
    return original.call(this, bytes, offset, length, position);
  });
  return { entered: entered.promise, release: () => release.resolve(), writes: () => writes, restore: () => gate.mockRestore() };
}

async function createProvider(root: string) {
  const policy = workspaceServicePolicy(root);
  const boundary = await createProviderBoundary(root, policy);
  const runner: RestrictedRunner = {
    support: {
      platform: 'unknown',
      architecture: 'test',
      isolation: 'unavailable',
      available: false,
      reason: 'Commands are intentionally unavailable in U7 file-provider tests.',
    },
    async run() { throw new Error('runner must not execute'); },
    close() {},
  };
  return { provider: await WorkspaceToolsProvider.create(boundary, policy, runner), boundary };
}

function requestContext(boundary: WorkspaceProviderBoundary) {
  return {
    commandId: crypto.randomUUID(),
    actor: {
      schemaVersion: 1 as const,
      actorId: 'agent:u7-provider',
      principalId: 'principal:u7-provider',
      kind: 'agent' as const,
      authenticated: false,
      capabilities: ['workspace.read', 'workspace.write'],
      delegationChain: [],
      executionProfile: 'standard' as const,
    },
    boundary,
    provenance: { source: 'agent-tool' as const, trust: 'untrusted' as const },
  };
}

function tempRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `cortx-workspace-u7-${label}-`));
  roots.push(root);
  return root;
}
