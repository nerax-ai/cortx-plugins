import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { chmod, link, mkdtemp, open, readFile, readdir, rename, rm, stat, symlink, writeFile, type FileHandle } from 'node:fs/promises';
import { fstatSync, type BigIntStats } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceFileService, WorkspaceRevisionConflictError } from '../src/services/files.js';
import { ToolAbortedError } from '../src/signals.js';
import { workspaceServicePolicy } from '../src/services/policy.js';

const roots: string[] = [];
type BinaryWrite = (this: FileHandle, data: Uint8Array, offset: number, length: number, position: number) => Promise<{ bytesWritten: number; buffer: Uint8Array }>;
type BinaryReadFile = (this: FileHandle) => Promise<Buffer>;
function spyBinaryWrite(prototype: FileHandle, implementation: BinaryWrite) {
  // This save path uses only FileHandle.write's buffer overload.
  return spyOn(prototype as unknown as { write: BinaryWrite }, 'write').mockImplementation(implementation);
}
function command(...args: string[]): string {
  const result = Bun.spawnSync(args);
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  return new TextDecoder().decode(result.stdout).trim();
}
const acl = (path: string) => command('/bin/ls', '-le', path).split('\n').slice(1);
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'cortx-safe-save-'));
  roots.push(root);
  const path = join(root, 'file.txt');
  await writeFile(path, 'original bytes');
  const handle = await open(path, 'r+');
  const prototype = Object.getPrototypeOf(handle) as typeof handle;
  await handle.close();
  return { root, path, prototype, files: new WorkspaceFileService(root, workspaceServicePolicy(root)) };
}

describe.skipIf(!['darwin', 'linux'].includes(process.platform))('failure-atomic binary saves', () => {
  test.each([0o600, 0o755])('preserves ordinary mode %s and ownership for empty and binary saves', async (mode) => {
    const { path, files } = await fixture();
    await chmod(path, mode);
    for (const bytes of [Buffer.alloc(0), Buffer.from([0, 255, 1])]) {
      const before = await stat(path);
      await files.writeBinary('file.txt', bytes);
      const after = await stat(path);
      expect(after.ino).not.toBe(before.ino);
      expect([after.mode, after.uid, after.gid]).toEqual([before.mode, before.uid, before.gid]);
      expect(await readFile(path)).toEqual(bytes);
    }
  });
  test('a partial write failure leaves the original bytes and revision intact', async () => {
    const { root, path, prototype, files } = await fixture();
    const before = await files.inspect('file.txt');
    const originalWrite = prototype.write as BinaryWrite;
    const fault = spyBinaryWrite(prototype, async function (this: typeof prototype, ...args: unknown[]) {
      await originalWrite.call(this, args[0] as Uint8Array, 0, 2, 0);
      throw new Error('injected write failure');
    });
    try {
      await expect(files.writeBinary('file.txt', Buffer.from('replacement'), before.revision)).rejects.toThrow('injected write failure');
    } finally { fault.mockRestore(); }
    expect(await readFile(path, 'utf8')).toBe('original bytes');
    expect((await files.inspect('file.txt')).revision).toBe(before.revision);
    expect(await readdir(root)).toEqual(['file.txt']);
  });

  test('short writes are completed instead of reporting bytes that were never saved', async () => {
    const { path, prototype, files } = await fixture();
    const originalWrite = prototype.write as BinaryWrite;
    const short = spyBinaryWrite(prototype, function (this: typeof prototype, ...args: unknown[]) {
      return originalWrite.call(this, args[0] as Uint8Array, args[1] as number, Math.min(args[2] as number, 2), args[3] as number);
    });
    try {
      const result = await files.writeBinary('file.txt', Buffer.from('replacement'));
      expect(result.bytesWritten).toBe(11);
      expect(await readFile(path, 'utf8')).toBe('replacement');
      expect(result.revision).toBe((await files.inspect('file.txt')).revision);
    } finally { short.mockRestore(); }
  });

  test('every supplied revision requires an existing target, including the missing diagnostic string', async () => {
    const { root, files } = await fixture();
    for (const expectedRevision of ['missing', '', 'arbitrary-revision']) {
      await expect(files.writeBinary('absent.txt', Buffer.from('must not create'), expectedRevision)).rejects.toMatchObject({
        code: 'revision_conflict', details: { path: 'absent.txt', expectedRevision, currentRevision: 'missing' },
      });
      expect(await readdir(root)).toEqual(['file.txt']);
    }
    await files.writeBinary('absent.txt', Buffer.from('allowed creation'));
    expect(await readFile(join(root, 'absent.txt'), 'utf8')).toBe('allowed creation');
  });

  test('abort during temp-file writing preserves the original and cleans the temporary entry', async () => {
    const { root, path, prototype, files } = await fixture();
    const controller = new AbortController();
    const originalWrite = prototype.write as BinaryWrite;
    const abort = spyBinaryWrite(prototype, async function (this: typeof prototype, ...args: unknown[]) {
      const result = await originalWrite.call(this, args[0] as Uint8Array, args[1] as number, args[2] as number, args[3] as number);
      controller.abort(new Error('fixture-private-host-reason'));
      return result;
    });
    try {
      await expect(files.writeBinary('file.txt', Buffer.from('replacement'), undefined, controller.signal)).rejects.toMatchObject({
        name: 'AbortError', message: 'Tool operation aborted',
      });
    } finally { abort.mockRestore(); }
    expect(await readFile(path, 'utf8')).toBe('original bytes');
    expect(await readdir(root)).toEqual(['file.txt']);
  });

  test.skipIf(process.platform !== 'darwin')('preserves mode, ownership, ACL and xattrs, but replaces the inode', async () => {
    const { root, path, files } = await fixture();
    await chmod(path, 0o755);
    command('/bin/chmod', '+a', 'everyone deny execute', path);
    command('/usr/bin/xattr', '-w', 'org.cortx.save', 'retained', path);
    const before = await stat(path);
    const beforeAcl = acl(path);
    const revision = (await files.inspect('file.txt')).revision;
    await files.writeBinary('file.txt', Buffer.from('replacement'), revision);
    const after = await stat(path);
    expect(after.ino).not.toBe(before.ino);
    expect([after.mode, after.uid, after.gid]).toEqual([before.mode, before.uid, before.gid]);
    expect(acl(path)).toEqual(beforeAcl);
    expect(command('/usr/bin/xattr', '-p', 'org.cortx.save', path)).toBe('retained');
    expect(await readFile(path, 'utf8')).toBe('replacement');
    expect(await readdir(root)).toEqual(['file.txt']);
  });

  test.skipIf(process.platform !== 'darwin')('removes inherited ACL before writing, and removes extra temporary metadata at commit', async () => {
    const { root, path, prototype, files } = await fixture();
    await chmod(path, 0o600);
    command('/bin/chmod', '+a', 'everyone allow read,readattr,readextattr,readsecurity,file_inherit', root);
    const originalWrite = prototype.write as BinaryWrite;
    const gate = spyBinaryWrite(prototype, async function (this: typeof prototype, ...args: unknown[]) {
      const name = (await readdir(root)).find((entry) => entry.startsWith('.cortx-save-'))!;
      const temporary = join(root, name);
      expect((await stat(temporary)).mode & 0o777).toBe(0o600);
      expect(acl(temporary)).toEqual([]);
      command('/usr/bin/xattr', '-w', 'org.cortx.extra', 'not-from-source', temporary);
      return originalWrite.call(this, args[0] as Uint8Array, args[1] as number, args[2] as number, args[3] as number);
    });
    try { await files.writeBinary('file.txt', Buffer.from('replacement')); }
    finally { gate.mockRestore(); }
    expect(acl(path)).toEqual([]);
    expect(command('/usr/bin/xattr', path)).not.toContain('org.cortx.extra');
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  test('rejects hard links and file flags without modifying either content or revision', async () => {
    const { root, path, files } = await fixture();
    await link(path, join(root, 'alias.txt'));
    const linked = (await files.inspect('file.txt')).revision;
    await expect(files.writeBinary('file.txt', Buffer.from('replacement'))).rejects.toMatchObject({ code: 'workspace_secure_substrate_unavailable' });
    expect((await files.inspect('file.txt')).revision).toBe(linked);
    expect(await readFile(join(root, 'alias.txt'), 'utf8')).toBe('original bytes');
    await rm(join(root, 'alias.txt'));
    if (process.platform !== 'darwin') return;
    command('/usr/bin/chflags', 'hidden', path);
    const flagged = (await files.inspect('file.txt')).revision;
    await expect(files.writeBinary('file.txt', Buffer.from('replacement'))).rejects.toMatchObject({ code: 'workspace_secure_substrate_unavailable' });
    expect((await files.inspect('file.txt')).revision).toBe(flagged);
    expect(await readdir(root)).toEqual(['file.txt']);
  });

  test('honors existing write permissions instead of replacing a read-only file through its directory', async () => {
    const { root, path, files } = await fixture();
    await chmod(path, 0o400);
    await expect(files.writeBinary('file.txt', Buffer.from('replacement'))).rejects.toMatchObject({ code: 'EACCES' });
    expect(await readFile(path, 'utf8')).toBe('original bytes');
    expect(await readdir(root)).toEqual(['file.txt']);
  });

  test('rejects stale or concurrently changed revisions and preserves the newer content', async () => {
    const { root, path, prototype, files } = await fixture();
    const before = (await files.inspect('file.txt')).revision;
    await writeFile(path, 'newer bytes');
    await expect(files.writeBinary('file.txt', Buffer.from('replacement'), before)).rejects.toMatchObject({ code: 'revision_conflict' });
    const revision = (await files.inspect('file.txt')).revision;
    const originalWrite = prototype.write as BinaryWrite;
    const race = spyBinaryWrite(prototype, async function (this: typeof prototype, ...args: unknown[]) {
      const result = await originalWrite.call(this, args[0] as Uint8Array, args[1] as number, args[2] as number, args[3] as number);
      await writeFile(path, 'external update');
      return result;
    });
    try {
      await expect(files.writeBinary('file.txt', Buffer.from('replacement'), revision)).rejects.toMatchObject({ code: 'revision_conflict' });
    } finally { race.mockRestore(); }
    expect(await readFile(path, 'utf8')).toBe('external update');
    expect(await readdir(root)).toEqual(['file.txt']);
  });

  test('distinguishes a pre-commit sync failure from an already committed save', async () => {
    const { root, path, prototype, files } = await fixture();
    const originalSync = prototype.sync;
    let failDirectory = false;
    const fault = spyOn(prototype, 'sync').mockImplementation(async function (this: typeof prototype) {
      if (fstatSync(this.fd).isDirectory() === failDirectory) throw new Error('injected sync failure');
      return originalSync.call(this);
    });
    try {
      await expect(files.writeBinary('file.txt', Buffer.from('replacement'))).rejects.toThrow('injected sync failure');
      expect(await readFile(path, 'utf8')).toBe('original bytes');
      failDirectory = true;
      await expect(files.writeBinary('file.txt', Buffer.from('replacement'))).rejects.toMatchObject({
        code: 'workspace_save_committed_unconfirmed', retryable: false, details: { committed: true },
      });
      expect(await readFile(path, 'utf8')).toBe('replacement');
    } finally { fault.mockRestore(); }
    expect(await readdir(root)).toEqual(['file.txt']);
  });

  test('creates nested files and preserves safe workspace-internal symlink semantics', async () => {
    const { root, path, files } = await fixture();
    await symlink('file.txt', join(root, 'alias.txt'));
    await files.writeBinary('alias.txt', Buffer.from('replacement'));
    expect(await readFile(path, 'utf8')).toBe('replacement');
    await files.writeBinary('new/nested.txt', Buffer.from('created'));
    expect(await readFile(join(root, 'new/nested.txt'), 'utf8')).toBe('created');
    await expect(files.writeBinary('.cortx/new/file.txt', Buffer.from('denied'))).rejects.toMatchObject({ code: 'workspace_path_denied' });
    expect(await readdir(root)).not.toContain('.cortx');
  });

  test.skipIf(process.platform !== 'darwin')('new files retain the parent-inherited ACL after private temporary writing', async () => {
    const { root, prototype, files } = await fixture();
    command('/bin/chmod', '+a', 'everyone allow read,readattr,readextattr,readsecurity,file_inherit', root);
    await writeFile(join(root, 'ordinary.txt'), 'ordinary');
    const expectedAcl = acl(join(root, 'ordinary.txt'));
    expect(expectedAcl.length).toBeGreaterThan(0);
    const originalWrite = prototype.write as BinaryWrite;
    const gate = spyBinaryWrite(prototype, async function (this: typeof prototype, ...args: unknown[]) {
      const temporary = join(root, (await readdir(root)).find((entry) => entry.startsWith('.cortx-save-'))!);
      expect(acl(temporary)).toEqual([]);
      return originalWrite.call(this, args[0] as Uint8Array, args[1] as number, args[2] as number, args[3] as number);
    });
    try { await files.writeBinary('created.txt', Buffer.from('created')); }
    finally { gate.mockRestore(); }
    expect(acl(join(root, 'created.txt'))).toEqual(expectedAcl);
  });

  test('rejects FIFO and special mode bits without opening a blocking reader', async () => {
    const { root, path, files } = await fixture();
    command('/usr/bin/mkfifo', join(root, 'pipe'));
    await expect(files.writeBinary('pipe', Buffer.from('replacement'))).rejects.toMatchObject({ code: 'workspace_secure_substrate_unavailable' });
    command('/bin/chmod', '4755', path);
    expect((await stat(path)).mode & 0o7000).toBe(0o4000);
    await expect(files.writeBinary('file.txt', Buffer.from('replacement'))).rejects.toMatchObject({ code: 'workspace_secure_substrate_unavailable' });
    expect(await readFile(path, 'utf8')).toBe('original bytes');
    expect((await readdir(root)).sort()).toEqual(['file.txt', 'pipe']);
  });

  test('does not commit or delete an externally substituted temporary entry', async () => {
    const { root, path, prototype, files } = await fixture();
    const originalWrite = prototype.write as BinaryWrite;
    let replaced = '';
    const gate = spyBinaryWrite(prototype, async function (this: typeof prototype, ...args: unknown[]) {
      const result = await originalWrite.call(this, args[0] as Uint8Array, args[1] as number, args[2] as number, args[3] as number);
      replaced = join(root, (await readdir(root)).find((entry) => entry.startsWith('.cortx-save-'))!);
      await rm(replaced);
      await writeFile(replaced, 'external temporary');
      return result;
    });
    try { await expect(files.writeBinary('file.txt', Buffer.from('replacement'))).rejects.toThrow('temporary entry changed'); }
    finally { gate.mockRestore(); }
    expect(await readFile(path, 'utf8')).toBe('original bytes');
    expect(await readFile(replaced, 'utf8')).toBe('external temporary');
  });

  test.each(['revision', 'write', 'cancel'] as const)('preserves the %s failure when cleanup also refuses an external temporary entry', async (kind) => {
    const { root, path, prototype, files } = await fixture();
    const expectedRevision = (await files.inspect('file.txt')).revision;
    const originalWrite = prototype.write as BinaryWrite;
    const originalClose = prototype.close;
    const writeFailure = Object.assign(new Error('injected write failure'), { code: 'EIO' });
    const controller = new AbortController();
    const closed: number[] = [];
    const handles: FileHandle[] = [];
    const closeGate = spyOn(prototype, 'close').mockImplementation(async function (this: FileHandle) {
      closed.push(this.fd);
      handles.push(this);
      return originalClose.call(this);
    });
    let externalTemporary = '';
    const gate = spyBinaryWrite(prototype, async function (this: typeof prototype, ...args: unknown[]) {
      const result = await originalWrite.call(this, args[0] as Uint8Array, args[1] as number, args[2] as number, args[3] as number);
      externalTemporary = join(root, (await readdir(root)).find((entry) => entry.startsWith('.cortx-save-'))!);
      await rm(externalTemporary);
      await writeFile(externalTemporary, 'external temporary');
      if (kind === 'revision') await writeFile(path, 'external update');
      if (kind === 'write') throw writeFailure;
      if (kind === 'cancel') controller.abort(new Error('fixture-private-host-reason'));
      return result;
    });
    let failure: unknown;
    try { await files.writeBinary('file.txt', Buffer.from('replacement'), expectedRevision, controller.signal); }
    catch (error) { failure = error; }
    finally { gate.mockRestore(); closeGate.mockRestore(); }
    if (kind === 'revision') {
      expect(failure).toBeInstanceOf(WorkspaceRevisionConflictError);
      expect(failure).toMatchObject({ code: 'revision_conflict', retryable: true, details: { expectedRevision } });
    } else if (kind === 'write') {
      expect(failure).toBe(writeFailure);
      expect(failure).toMatchObject({ code: 'EIO' });
    } else {
      expect(failure).toBeInstanceOf(ToolAbortedError);
      expect(failure).toMatchObject({ name: 'AbortError', message: 'Tool operation aborted' });
      expect(String(failure)).not.toContain('fixture-private-host-reason');
    }
    expect(failure).toMatchObject({ cleanupErrors: [expect.objectContaining({ message: expect.stringContaining('temporary entry changed') })] });
    expect(closed.length).toBeGreaterThanOrEqual(2);
    expect(handles.every((handle) => handle.fd === -1)).toBe(true);
    expect(await readFile(path, 'utf8')).toBe(kind === 'revision' ? 'external update' : 'original bytes');
    expect(await readFile(externalTemporary, 'utf8')).toBe('external temporary');
  });

  test('a post-commit close failure still reports committed and closes the remaining handles despite cancellation', async () => {
    const { root, path, prototype, files } = await fixture();
    const controller = new AbortController();
    const originalClose = prototype.close;
    const closeFailure = Object.assign(new Error('injected close failure'), { code: 'EIO' });
    let parentClosed = false;
    const gate = spyOn(prototype, 'close').mockImplementation(async function (this: FileHandle) {
      const directory = fstatSync(this.fd).isDirectory();
      await originalClose.call(this);
      if (directory) parentClosed = true;
      else {
        controller.abort(new Error('fixture-private-host-reason'));
        throw closeFailure;
      }
    });
    try {
      await expect(files.writeBinary('file.txt', Buffer.from('replacement'), undefined, controller.signal)).rejects.toMatchObject({
        code: 'workspace_save_committed_unconfirmed', retryable: false, details: { committed: true }, cause: closeFailure,
      });
    } finally { gate.mockRestore(); }
    expect(parentClosed).toBe(true);
    expect(await readFile(path, 'utf8')).toBe('replacement');
    expect(await readdir(root)).toEqual(['file.txt']);
  });

  test.each(['writeText', 'replaceText'] as const)('%s uses the same failure-atomic save path', async (method) => {
    const { root, path, prototype, files } = await fixture();
    const originalWrite = prototype.write as BinaryWrite;
    const fault = spyBinaryWrite(prototype, async function (this: FileHandle, bytes) {
      await originalWrite.call(this, bytes, 0, 2, 0);
      throw new Error('injected text write failure');
    });
    try {
      const operation = method === 'writeText' ? files.writeText('file.txt', 'replacement') : files.replaceText('file.txt', 'original', 'replacement');
      await expect(operation).rejects.toThrow('injected text write failure');
    } finally { fault.mockRestore(); }
    expect(await readFile(path, 'utf8')).toBe('original bytes');
    expect(await readdir(root)).toEqual(['file.txt']);
  });

  test.each([undefined, 4])('rejects a read that changed during transfer (maxBytes=%s)', async (maxBytes) => {
    const { path, prototype, files } = await fixture();
    const originalReadFile = prototype.readFile as BinaryReadFile;
    const originalRead = prototype.read;
    const readFileGate = spyOn(prototype as unknown as { readFile: BinaryReadFile }, 'readFile').mockImplementation(async function (this: FileHandle) {
      const content = await originalReadFile.call(this);
      await writeFile(path, 'externally changed bytes');
      return content;
    });
    const readGate = spyOn(prototype, 'read').mockImplementation(async function (this: FileHandle, ...args) {
      const result = await Reflect.apply(originalRead, this, args);
      await writeFile(path, 'externally changed bytes');
      return result;
    });
    try { await expect(files.readBinary('file.txt', undefined, maxBytes)).rejects.toMatchObject({ code: 'revision_conflict', retryable: true }); }
    finally { readFileGate.mockRestore(); readGate.mockRestore(); }
  });

  test.each([undefined, 4])('does not accept an incomplete buffer with unchanged stat (maxBytes=%s)', async (maxBytes) => {
    const { prototype, files } = await fixture();
    const readFileGate = spyOn(prototype as unknown as { readFile: BinaryReadFile }, 'readFile').mockImplementation(async () => Buffer.from('o'));
    const originalRead = prototype.read;
    const readGate = spyOn(prototype, 'read').mockImplementation(async function (this: FileHandle, ...args) {
      const result = await Reflect.apply(originalRead, this, args);
      return { ...result, bytesRead: 0 };
    });
    try { await expect(files.readBinary('file.txt', undefined, maxBytes)).rejects.toMatchObject({ code: 'revision_conflict' }); }
    finally { readFileGate.mockRestore(); readGate.mockRestore(); }
  });

  test('zero-progress writes reject and leave the original intact', async () => {
    const { root, path, prototype, files } = await fixture();
    const gate = spyBinaryWrite(prototype, async function (bytes) { return { buffer: bytes, bytesWritten: 0 }; });
    try { await expect(files.writeBinary('file.txt', Buffer.from('replacement'))).rejects.toThrow('invalid write progress'); }
    finally { gate.mockRestore(); }
    expect(await readFile(path, 'utf8')).toBe('original bytes');
    expect(await readdir(root)).toEqual(['file.txt']);
  });

  test('independent module classes share the same mutation queue', async () => {
    const { root, path, prototype, files } = await fixture();
    // Bun normalizes file query strings, so build a genuinely independent module.
    const bundled = await Bun.build({ entrypoints: [new URL('../src/services/files.ts', import.meta.url).pathname], target: 'bun', format: 'esm', outdir: join(root, 'independent-module') });
    expect(bundled.success).toBe(true);
    const duplicateUrl = bundled.outputs[0]!.path;
    const duplicate = await import(duplicateUrl) as typeof import('../src/services/files.js');
    expect(duplicate.WorkspaceFileService).not.toBe(WorkspaceFileService);
    const other = new duplicate.WorkspaceFileService(root, workspaceServicePolicy(root));
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const originalWrite = prototype.write as BinaryWrite;
    const trace: string[] = [];
    const gate = spyBinaryWrite(prototype, async function (this: FileHandle, bytes, offset, length, position) {
      const value = Buffer.from(bytes).toString();
      trace.push(value);
      if (value === 'first') { entered.resolve(); await release.promise; }
      return originalWrite.call(this, bytes, offset, length, position);
    });
    const first = files.writeBinary('file.txt', Buffer.from('first'));
    const pending: Promise<unknown>[] = [first];
    try {
      await entered.promise;
      pending.push(other.writeBinary('file.txt', Buffer.from('second')));
      await Bun.sleep(25);
      expect(trace).toEqual(['first']);
      release.resolve();
      await Promise.all(pending);
      expect(trace).toEqual(['first', 'second']);
      expect(await readFile(path, 'utf8')).toBe('second');
    } finally { release.resolve(); await Promise.allSettled(pending); gate.mockRestore(); }
  });

  test.skipIf(process.platform !== 'darwin').each(['writeText', 'replaceText'] as const)('%s retains metadata and its existing service return shape', async (method) => {
    const { path, files } = await fixture();
    command('/bin/chmod', '755', path);
    command('/bin/chmod', '+a', 'everyone deny execute', path);
    command('/usr/bin/xattr', '-w', 'org.cortx.save', 'retained', path);
    const before = await stat(path), beforeAcl = acl(path);
    if (method === 'writeText') expect(await files.writeText('file.txt', 'replacement')).toBe(11);
    else expect(await files.replaceText('file.txt', 'original', 'replacement')).toEqual({ before: 'original bytes', after: 'replacement bytes' });
    const after = await stat(path);
    expect(after.ino).not.toBe(before.ino);
    expect([after.mode, after.uid, after.gid]).toEqual([before.mode, before.uid, before.gid]);
    expect(acl(path)).toEqual(beforeAcl);
    expect(command('/usr/bin/xattr', '-p', 'org.cortx.save', path)).toBe('retained');
  });

  test('a real rename permission failure preserves original bytes and reports the cleanup failure separately', async () => {
    const { root, path, prototype, files } = await fixture();
    const originalWrite = prototype.write as BinaryWrite;
    const gate = spyBinaryWrite(prototype, async function (this: FileHandle, bytes, offset, length, position) {
      const result = await originalWrite.call(this, bytes, offset, length, position);
      await chmod(root, 0o500);
      return result;
    });
    let failure: unknown;
    try { await files.writeBinary('file.txt', Buffer.from('replacement')); }
    catch (error) { failure = error; }
    finally { gate.mockRestore(); await chmod(root, 0o700); }
    expect(failure).toMatchObject({ code: 'EACCES', message: 'renameat workspace save: EACCES', cleanupErrors: [expect.objectContaining({ code: 'EACCES' })] });
    expect(await readFile(path, 'utf8')).toBe('original bytes');
  });

  test('cancellation after the rename commit does not turn a completed save into an abort', async () => {
    const { path, prototype, files } = await fixture();
    const originalSync = prototype.sync;
    const controller = new AbortController();
    const gate = spyOn(prototype, 'sync').mockImplementation(async function (this: FileHandle) {
      if (fstatSync(this.fd).isDirectory()) controller.abort(new Error('fixture-private-reason'));
      return originalSync.call(this);
    });
    try {
      const result = await files.writeText('file.txt', 'replacement', controller.signal);
      expect(result).toBe(11);
      expect(await readFile(path, 'utf8')).toBe('replacement');
    } finally { gate.mockRestore(); }
  });

  test('a metadata verification mismatch refuses commit and cleans the temporary inode', async () => {
    const { root, path, prototype, files } = await fixture();
    type BigIntStat = (this: FileHandle, options: { bigint: true }) => Promise<BigIntStats>;
    const originalStat = prototype.stat as BigIntStat;
    const gate = spyOn(prototype as unknown as { stat: BigIntStat }, 'stat').mockImplementation(async function (this: FileHandle, options) {
      const value = await originalStat.call(this, options);
      return Object.assign(value, { uid: value.uid + 1n });
    });
    try { await expect(files.writeBinary('file.txt', Buffer.from('replacement'))).rejects.toMatchObject({ code: 'workspace_secure_substrate_unavailable' }); }
    finally { gate.mockRestore(); }
    expect(await readFile(path, 'utf8')).toBe('original bytes');
    expect(await readdir(root)).toEqual(['file.txt']);
  });

  test.each([false, true])('refuses temporary permissions changed during sync (new=%s)', async (create) => {
    const { root, path, prototype, files } = await fixture();
    const originalSync = prototype.sync;
    const gate = spyOn(prototype, 'sync').mockImplementation(async function (this: FileHandle) {
      await originalSync.call(this);
      if (!fstatSync(this.fd).isDirectory()) await this.chmod(0o777);
    });
    try { await expect(files.writeBinary(create ? 'new.txt' : 'file.txt', Buffer.from('replacement'))).rejects.toThrow('temporary'); }
    finally { gate.mockRestore(); }
    expect(await readFile(path, 'utf8')).toBe('original bytes');
    expect(await readdir(root)).toEqual(['file.txt']);
  });
  test('rejects a parent moved outside the workspace during temporary sync', async () => {
    const { root, prototype, files } = await fixture();
    const outside = await mkdtemp(join(tmpdir(), 'cortx-save-parent-outside-'));
    roots.push(outside);
    const moved = join(outside, 'moved');
    const originalSync = prototype.sync;
    const gate = spyOn(prototype, 'sync').mockImplementation(async function (this: FileHandle) {
      await originalSync.call(this);
      if (!fstatSync(this.fd).isDirectory()) {
        await rename(root, moved);
        // Keep the authorized root present but no longer containing our retained parent.
        command('/bin/mkdir', root);
      }
    });
    try { await expect(files.writeBinary('file.txt', Buffer.from('replacement'))).rejects.toMatchObject({ code: 'workspace_path_outside_root' }); }
    finally { gate.mockRestore(); }
    expect(await readFile(join(moved, 'file.txt'), 'utf8')).toBe('original bytes');
    expect(await readdir(moved)).toEqual(['file.txt']);
    expect(await readdir(root)).toEqual([]);
  });
});

describe.skipIf(process.platform !== 'linux')('Linux metadata safety', () => {
  async function setAttribute(path: string, name: string, value: Buffer) {
    const { dlopen, FFIType: t, ptr } = await import('bun:ffi');
    const lib = dlopen('libc.so.6', { setxattr: { args: [t.ptr, t.ptr, t.ptr, t.u64, t.i32], returns: t.i32 } });
    try {
      expect(lib.symbols.setxattr(ptr(Buffer.from(`${path}\0`)), ptr(Buffer.from(`${name}\0`)), ptr(value), value.length, 0)).toBe(0);
    } finally { lib.close(); }
  }
  function posixAcl() {
    // Named-user ACL, so the kernel cannot reduce it to ordinary mode bits.
    const value = Buffer.alloc(4 + 5 * 8);
    value.writeUInt32LE(2);
    [[1, 6, 0xffffffff], [2, 4, 65533], [4, 0, 0xffffffff], [16, 4, 0xffffffff], [32, 0, 0xffffffff]].forEach(([tag, perm, id], index) => {
      const offset = 4 + index * 8;
      value.writeUInt16LE(tag!, offset); value.writeUInt16LE(perm!, offset + 2); value.writeUInt32LE(id!, offset + 4);
    });
    return value;
  }
  test.each(['user.cortx-save', 'user.large', 'system.posix_acl_access'])('rejects %s without changing original content or metadata', async (name) => {
    const { root, path, files } = await fixture();
    await setAttribute(path, name, name === 'user.large' ? Buffer.alloc(2048, 42) : name.startsWith('user.') ? Buffer.from('retained') : posixAcl());
    const before = await stat(path);
    const revision = (await files.inspect('file.txt')).revision;
    await expect(files.writeBinary('file.txt', Buffer.from('replacement'))).rejects.toMatchObject({ code: 'workspace_secure_substrate_unavailable' });
    expect((await files.inspect('file.txt')).revision).toBe(revision);
    expect((await stat(path)).ino).toBe(before.ino);
    expect(await readFile(path, 'utf8')).toBe('original bytes');
    expect(await readdir(root)).toEqual(['file.txt']);
  });
  test.each([false, true])('rejects inherited default ACL before writing any temporary content (new=%s)', async (create) => {
    const { root, prototype, files } = await fixture();
    await setAttribute(root, 'system.posix_acl_default', posixAcl());
    const gate = spyBinaryWrite(prototype, async () => { throw new Error('must not write private content'); });
    try {
      await expect(files.writeBinary(create ? 'new.txt' : 'file.txt', Buffer.from('replacement'))).rejects.toMatchObject({ code: 'workspace_secure_substrate_unavailable' });
      expect(gate).not.toHaveBeenCalled();
    } finally { gate.mockRestore(); }
    expect(await readdir(root)).toEqual(['file.txt']);
  });
  test.each([false, true])('rejects metadata introduced on the temporary inode (new=%s)', async (create) => {
    const { root, path, prototype, files } = await fixture();
    const originalWrite = prototype.write as BinaryWrite;
    const gate = spyBinaryWrite(prototype, async function (...args) {
      const result = await originalWrite.apply(this, args);
      const name = (await readdir(root)).find((entry) => entry.startsWith('.cortx-save-'))!;
      await setAttribute(join(root, name), 'user.injected', Buffer.from('must not silently inherit'));
      return result;
    });
    try { await expect(files.writeBinary(create ? 'new.txt' : 'file.txt', Buffer.from('replacement'))).rejects.toMatchObject({ code: 'workspace_secure_substrate_unavailable' }); }
    finally { gate.mockRestore(); }
    expect(await readFile(path, 'utf8')).toBe('original bytes');
    expect(await readdir(root)).toEqual(['file.txt']);
  });
  test('rejects nodump instead of silently dropping a file policy', async () => {
    const { path, files } = await fixture();
    const { dlopen, FFIType: t, ptr } = await import('bun:ffi');
    const lib = dlopen('libc.so.6', { ioctl: { args: [t.i32, t.u64, t.ptr], returns: t.i32 } });
    const handle = await open(path, 'r');
    try {
      const flags = Buffer.alloc(8);
      expect(lib.symbols.ioctl(handle.fd, 0x80086601, ptr(flags))).toBe(0);
      flags.writeBigUInt64LE(flags.readBigUInt64LE(0) | 0x40n);
      expect(lib.symbols.ioctl(handle.fd, 0x40086602, ptr(flags))).toBe(0);
    } finally { await handle.close(); lib.close(); }
    const before = (await files.inspect('file.txt')).revision;
    await expect(files.writeBinary('file.txt', Buffer.from('replacement'))).rejects.toMatchObject({ code: 'workspace_secure_substrate_unavailable' });
    expect((await files.inspect('file.txt')).revision).toBe(before);
    expect(await readFile(path, 'utf8')).toBe('original bytes');
  });
  test.skipIf(!process.env.CORTX_LINUX_TRUSTED_FIXTURE)('rejects a root-prepared hidden trusted attribute as an unprivileged user', async () => {
    expect(process.geteuid!()).not.toBe(0);
    const root = process.env.CORTX_LINUX_TRUSTED_FIXTURE!;
    const { dlopen, FFIType: t } = await import('bun:ffi');
    const lib = dlopen('libc.so.6', { flistxattr: { args: [t.i32, t.ptr, t.u64], returns: t.i64 } });
    const handle = await open(join(root, 'trusted-xattr'), 'r');
    try {
      expect((await handle.stat()).uid).toBe(process.geteuid!());
      expect(Number(lib.symbols.flistxattr(handle.fd, null, 0))).toBe(0);
    } finally { await handle.close(); lib.close(); }
    const files = new WorkspaceFileService(root, workspaceServicePolicy(root));
    const before = await files.readBinary('trusted-xattr');
    await expect(files.writeBinary('trusted-xattr', Buffer.from('replacement'))).rejects.toMatchObject({ code: 'workspace_secure_substrate_unavailable' });
    const after = await files.readBinary('trusted-xattr');
    expect(after.revision).toBe(before.revision);
    expect(after.content).toEqual(before.content);
  });
  test.skipIf(!process.env.CORTX_LINUX_UNSUPPORTED_ROOT)('unsupported filesystem remains readable but rejects saves', async () => {
    const root = await mkdtemp(join(process.env.CORTX_LINUX_UNSUPPORTED_ROOT!, 'cortx-unsupported-fs-'));
    roots.push(root);
    await writeFile(join(root, 'file.txt'), 'original');
    const files = new WorkspaceFileService(root, workspaceServicePolicy(root));
    expect((await files.readBinary('file.txt')).content.toString()).toBe('original');
    await expect(files.writeBinary('file.txt', Buffer.from('replacement'))).rejects.toMatchObject({ code: 'workspace_secure_substrate_unavailable' });
    expect(await readFile(join(root, 'file.txt'), 'utf8')).toBe('original');
    expect(await readdir(root)).toEqual(['file.txt']);
  });
  test.each(['project-id', 'ioctl-failure'])('injected %s is rejected, not mistaken for empty metadata', async (kind) => {
    const { root, path } = await fixture();
    const source = `
      import { mock, expect } from 'bun:test';
      import * as ffi from 'bun:ffi';
      const real = { ...ffi };
      let intercepted = 0;
      mock.module('bun:ffi', () => ({ ...real, dlopen(path, symbols) {
        const library = real.dlopen(path, symbols);
        if (!symbols.fstatfs) return library;
        return { ...library, symbols: { ...library.symbols, ioctl(fd, request, result) {
          if (request !== 0x801c581f) return library.symbols.ioctl(fd, request, result);
          intercepted++;
          if (${JSON.stringify(kind)} === 'ioctl-failure') return -1;
          const status = library.symbols.ioctl(fd, request, result);
          new DataView(real.toArrayBuffer(result, 0, 28)).setUint32(12, 17, true);
          return status;
        } } };
      } }));
      const { WorkspaceFileService } = await import(${JSON.stringify(new URL('../src/services/files.ts', import.meta.url).href)});
      const files = new WorkspaceFileService(${JSON.stringify(root)}, { deniedPaths: [] });
      await expect(files.writeBinary('file.txt', Buffer.from('replacement'))).rejects.toMatchObject({ code: 'workspace_secure_substrate_unavailable' });
      expect(intercepted).toBeGreaterThan(0);
    `;
    const child = Bun.spawn([process.execPath, '--no-env-file', '-e', source], { stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(await readFile(path, 'utf8')).toBe('original bytes');
    expect(await readdir(root)).toEqual(['file.txt']);
  });
});
