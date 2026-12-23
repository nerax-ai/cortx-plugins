import { constants } from 'fs';
import { closeSync, fchmodSync, fchownSync, fstatSync, type BigIntStats } from 'fs';
import { lstat, open, realpath, type FileHandle } from 'fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import type { Pointer } from 'bun:ffi';
import { getSystemErrorName } from 'node:util';
import { throwIfToolAborted } from './signals.js';

export class WorkspacePathError extends Error {
  readonly code: 'workspace_path_outside_root' | 'workspace_path_denied';

  constructor(label: string, input: string, code: WorkspacePathError['code'] = 'workspace_path_outside_root') {
    super(code === 'workspace_path_denied'
      ? `${label} is reserved for Cortx product storage: ${input}`
      : `${label} must stay within the current workspace: ${input}`);
    this.name = 'WorkspacePathError';
    this.code = code;
  }
}

export class WorkspaceSecureMutationUnavailableError extends Error {
  readonly code = 'workspace_secure_substrate_unavailable' as const;

  constructor(message = 'Secure handle-relative workspace file operations are unavailable on this platform.') {
    super(message);
    this.name = 'WorkspaceSecureMutationUnavailableError';
  }
}

export interface WorkspacePathPolicy {
  deniedPaths?: readonly string[];
}

export function isWorkspacePathError(error: unknown): error is WorkspacePathError {
  return error instanceof WorkspacePathError;
}

export async function secureWorkspaceFileSubstrateAvailable(): Promise<boolean> {
  return Boolean(await (openAtFunction ??= loadOpenAt()));
}

function isOutsideRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

function resolveAgainstRoot(root: string, realRoot: string, input: string, label: string): string {
  const target = resolve(root, input);
  if (!isOutsideRoot(root, target)) return target;
  if (isAbsolute(input)) {
    const canonicalInput = resolve(input);
    if (!isOutsideRoot(realRoot, canonicalInput)) return canonicalInput;
  }
  throw new WorkspacePathError(label, input);
}

async function lstatIfExists(target: string) {
  try {
    return await lstat(target);
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function realpathIfExists(target: string): Promise<string | undefined> {
  try {
    return await realpath(target);
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function canonicalPathInside(root: string, realRoot: string, target: string, input: string, label: string): Promise<string> {
  const parts = relative(root, target).split(sep).filter(Boolean);
  let lexicalCursor = root;
  let realCursor = realRoot;

  for (let i = 0; i < parts.length; i++) {
    lexicalCursor = join(lexicalCursor, parts[i]);
    const stat = await lstatIfExists(lexicalCursor);
    if (!stat) return join(realCursor, ...parts.slice(i));
    realCursor = await realpath(lexicalCursor);
    if (isOutsideRoot(realRoot, realCursor)) throw new WorkspacePathError(label, input);
  }
  return realCursor;
}

async function ensureParentInside(root: string, realRoot: string, target: string, input: string, label: string, policy: WorkspacePathPolicy, policyRoot = root): Promise<string> {
  const parentParts = relative(root, dirname(target)).split(sep).filter(Boolean);
  let lexicalCursor = root;
  let realCursor = realRoot;

  for (const part of parentParts) {
    lexicalCursor = join(lexicalCursor, part);
    const existing = await lstatIfExists(lexicalCursor);
    if (!existing) {
      realCursor = join(realCursor, part);
      await createWorkspaceDirectoryNoFollow(policyRoot, realCursor, policy);
      lexicalCursor = realCursor;
      continue;
    }
    realCursor = await realpath(lexicalCursor);
    if (isOutsideRoot(realRoot, realCursor)) throw new WorkspacePathError(label, input);
  }
  return realCursor;
}

export async function resolveWorkspacePath(cwd: string, input: string, label = 'path'): Promise<string> {
  return resolveWorkspacePathWithPolicy(cwd, input, label);
}

export async function resolveWorkspacePathWithPolicy(
  cwd: string,
  input: string,
  label = 'path',
  policy: WorkspacePathPolicy = {},
): Promise<string> {
  const root = resolve(cwd);
  const realRoot = await realpath(root);
  const target = resolveAgainstRoot(root, realRoot, input, label);
  const canonical = isOutsideRoot(realRoot, target)
    ? await canonicalPathInside(root, realRoot, target, input, label)
    : await canonicalPathInside(realRoot, realRoot, target, input, label);
  await assertNotDenied(root, realRoot, canonical, input, label, policy);
  return canonical;
}

export async function resolveWritableWorkspacePath(
  cwd: string,
  input: string,
  label = 'path',
  policy: WorkspacePathPolicy = {},
): Promise<string> {
  const root = resolve(cwd);
  const realRoot = await realpath(root);
  const target = resolveAgainstRoot(root, realRoot, input, label);
  const realParent = isOutsideRoot(realRoot, target)
    ? await ensureParentInside(root, realRoot, target, input, label, policy)
    : await ensureParentInside(realRoot, realRoot, target, input, label, policy, root);

  const realTarget = await realpathIfExists(target);
  if (realTarget && isOutsideRoot(realRoot, realTarget)) throw new WorkspacePathError(label, input);
  const canonical = realTarget ?? join(realParent, basename(target));
  await assertNotDenied(root, realRoot, canonical, input, label, policy);
  return canonical;
}

async function assertNotDenied(
  root: string,
  realRoot: string,
  target: string,
  input: string,
  label: string,
  policy: WorkspacePathPolicy,
): Promise<void> {
  for (const deniedInput of policy.deniedPaths ?? []) {
    const deniedTarget = resolveAgainstRoot(root, realRoot, deniedInput, 'denied path');
    const denied = isOutsideRoot(realRoot, deniedTarget)
      ? await canonicalPathInside(root, realRoot, deniedTarget, deniedInput, 'denied path')
      : await canonicalPathInside(realRoot, realRoot, deniedTarget, deniedInput, 'denied path');
    if (!isOutsideRoot(denied, target)) throw new WorkspacePathError(label, input, 'workspace_path_denied');
  }
}

function noFollowFlag(): number {
  return typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
}

export async function readTextNoFollow(path: string): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | noFollowFlag());
  try {
    return await handle.readFile('utf-8');
  } finally {
    await handle.close();
  }
}

export async function writeTextNoFollow(path: string, content: string): Promise<void> {
  const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | noFollowFlag(), 0o666);
  try {
    await handle.writeFile(content, 'utf-8');
  } finally {
    await handle.close();
  }
}

export async function replaceTextNoFollow(path: string, content: string): Promise<void> {
  const handle = await open(path, constants.O_WRONLY | constants.O_TRUNC | noFollowFlag());
  try {
    await handle.writeFile(content, 'utf-8');
  } finally {
    await handle.close();
  }
}

export async function openWorkspaceFileNoFollow(
  cwd: string,
  input: string,
  flags: number,
  policy: WorkspacePathPolicy = {},
  mode = 0o666,
  label = 'path',
): Promise<FileHandle> {
  const writable = (flags & (constants.O_WRONLY | constants.O_RDWR | constants.O_CREAT | constants.O_TRUNC)) !== 0;
  const target = writable
    ? await resolveWritableWorkspacePath(cwd, input, label, policy)
    : await resolveWorkspacePathWithPolicy(cwd, input, label, policy);
  const root = resolve(cwd);
  const realRoot = await realpath(root);
  const parentPath = dirname(target);
  const parent = await open(parentPath, constants.O_RDONLY | directoryFlag() | noFollowFlag());
  try {
    const parentReference = descriptorPath(parent.fd);
    if (!parentReference) {
      throw new WorkspaceSecureMutationUnavailableError();
    }
    const realParent = await realpath(parentReference);
    if (isOutsideRoot(realRoot, realParent)) throw new WorkspacePathError(label, input);
    await assertNotDenied(root, realRoot, join(realParent, basename(target)), input, label, policy);
    const childName = basename(target);
    const opened = await openAnchoredFile(parent.fd, childName, flags | noFollowFlag(), mode);
    if (!opened) throw new WorkspaceSecureMutationUnavailableError();
    const anchoredFd = opened.fd;
    if (anchoredFd < 0) {
      if ((flags & constants.O_CREAT) === 0) await lstat(join(realParent, childName));
      throw new Error(`Failed to open workspace ${label}: ${input}`);
    }
    if (opened.created) fchmodSync(anchoredFd, mode & ~process.umask());
    let handle: FileHandle;
    try {
      handle = await materializeAnchoredHandle(
        anchoredFd,
        join(realParent, childName),
        flags,
        input,
        label,
      );
    } finally {
      closeSync(anchoredFd);
    }
    try {
      await verifyOpenedFile(handle, target, root, realRoot, input, label, policy);
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  } finally {
    await parent.close();
  }
}

async function materializeAnchoredHandle(
  anchoredFd: number,
  target: string,
  flags: number,
  input: string,
  label: string,
): Promise<FileHandle> {
  const reference = descriptorPath(anchoredFd);
  if (!reference) throw new WorkspaceSecureMutationUnavailableError();
  try {
    return await open(reference, duplicateFlags(flags));
  } catch (error) {
    if (!isPermissionDenied(error)) throw error;
  }

  const handle = await open(target, duplicateFlags(flags) | noFollowFlag());
  try {
    const anchored = fstatSync(anchoredFd);
    const reopened = await handle.stat();
    if (anchored.dev !== reopened.dev || anchored.ino !== reopened.ino) {
      throw new Error(`Workspace ${label} changed while opening: ${input}`);
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

function isPermissionDenied(error: unknown): boolean {
  const code = (error as { code?: string }).code;
  return code === 'EPERM' || code === 'EACCES';
}

async function openAnchoredFile(
  directoryFd: number,
  name: string,
  flags: number,
  mode: number,
): Promise<{ fd: number; created: boolean } | undefined> {
  if ((flags & constants.O_CREAT) !== 0 && (flags & constants.O_EXCL) === 0) {
    const createdFd = await openAt(directoryFd, name, flags | constants.O_EXCL, mode);
    if (createdFd === undefined) return undefined;
    if (createdFd >= 0) return { fd: createdFd, created: true };
  }
  const fd = await openAt(directoryFd, name, flags, mode);
  return fd === undefined ? undefined : { fd, created: false };
}

type OpenAt = (directoryFd: number, path: Pointer, flags: number, mode: number) => number;
let openAtFunction: Promise<OpenAt | undefined> | undefined;

async function openAt(directoryFd: number, name: string, flags: number, mode: number): Promise<number | undefined> {
  const fn = await (openAtFunction ??= loadOpenAt());
  if (!fn) return undefined;
  const { ptr } = await import('bun:ffi');
  const path = Buffer.from(`${name}\0`);
  return fn(directoryFd, ptr(path), flags, mode);
}

async function loadOpenAt(): Promise<OpenAt | undefined> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return undefined;
  try {
    const { dlopen, FFIType } = await import('bun:ffi');
    const library = dlopen(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6', {
      openat: {
        args: [FFIType.i32, FFIType.cstring, FFIType.i32, FFIType.i32],
        returns: FFIType.i32,
      },
    });
    return library.symbols.openat as OpenAt;
  } catch { return undefined; }
}

function duplicateFlags(flags: number): number {
  if ((flags & constants.O_RDWR) !== 0) return constants.O_RDWR;
  if ((flags & constants.O_WRONLY) !== 0) return constants.O_WRONLY;
  return constants.O_RDONLY;
}

async function verifyOpenedFile(
  handle: FileHandle,
  target: string,
  root: string,
  realRoot: string,
  input: string,
  label: string,
  policy: WorkspacePathPolicy,
): Promise<void> {
  const reference = descriptorPath(handle.fd);
  let openedPath: string | undefined;
  if (reference) {
    try {
      openedPath = await realpath(reference);
    } catch (error) {
      if (!isPermissionDenied(error)) throw error;
      const [opened, current] = await Promise.all([handle.stat(), lstat(target)]);
      if (opened.dev !== current.dev || opened.ino !== current.ino) {
        throw new Error(`Workspace ${label} changed while verifying: ${input}`);
      }
      openedPath = await realpath(target);
    }
  }
  if (!openedPath) return;
  if (isOutsideRoot(realRoot, openedPath)) throw new WorkspacePathError(label, input);
  await assertNotDenied(root, realRoot, openedPath, input, label, policy);
}

function descriptorPath(fd: number): string | undefined {
  if (process.platform === 'darwin') return `/dev/fd/${fd}`;
  if (process.platform === 'linux') return `/proc/self/fd/${fd}`;
  return undefined;
}

function directoryFlag(): number {
  return typeof constants.O_DIRECTORY === 'number' ? constants.O_DIRECTORY : 0;
}

interface AnchoredMutationTarget {
  parent: FileHandle;
  name: string;
}

/** A rename has committed; callers must read the file before deciding to retry. */
export class WorkspaceSaveCommittedError extends Error {
  readonly code = 'workspace_save_committed_unconfirmed';
  readonly retryable = false;
  readonly details = { committed: true };

  constructor(cause: unknown) {
    super('Workspace save committed, but final confirmation failed; read the file before retrying.', { cause });
    this.name = 'WorkspaceSaveCommittedError';
  }
}

/** Internal binary-save substrate. It never truncates the existing inode. */
export async function replaceWorkspaceFileNoFollow(
  cwd: string,
  input: string,
  content: Uint8Array,
  policy: WorkspacePathPolicy,
  options: { validate: (stat: BigIntStats | undefined) => void; signal?: AbortSignal },
): Promise<BigIntStats> {
  const native = await requireSaveSubstrate();
  throwIfToolAborted(undefined, options.signal);
  const canonical = await resolveWritableWorkspacePath(cwd, input, 'path', policy);
  const target = await openMutationTarget(cwd, canonical, 'path', policy);
  let originalFd: number | undefined;
  let temporary: FileHandle | undefined;
  let temporaryName: string | undefined;
  let temporaryIdentity: BigIntStats | undefined;
  let inheritedAcl: { restore: (fd: number) => void; dispose: () => void } | undefined;
  let committed = false;
  let primaryFailure: { error: unknown } | undefined;
  try {
    try {
      originalFd = native.open(target.parent.fd, target.name, constants.O_RDONLY | constants.O_NONBLOCK | noFollowFlag(), 0, true);
      const before = originalFd === undefined ? undefined : fstatSync(originalFd, { bigint: true });
      options.validate(before);
      if (before) {
        assertReplaceableFile(before);
        native.assertNoFlags(originalFd!);
        const writable = native.open(target.parent.fd, target.name, constants.O_RDWR | constants.O_NONBLOCK | noFollowFlag(), 0)!;
        try {
          if (!sameFileVersion(before, fstatSync(writable, { bigint: true }))) throw new Error(`Workspace file changed while checking write access: ${input}`);
        } finally { closeSync(writable); }
      }
      temporaryName = `.cortx-save-${crypto.randomUUID()}`;
      const fd = native.open(target.parent.fd, temporaryName, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | noFollowFlag(), 0o600)!;
      try {
        temporaryIdentity = fstatSync(fd, { bigint: true });
        if (!before) inheritedAcl = native.captureAcl(fd);
        native.clearAcl(fd);
        fchmodSync(fd, 0o600);
        // The private temporary inode is writable. Do not fall back to an absolute path.
        temporary = await open(descriptorPath(fd)!, constants.O_RDWR);
      } finally { closeSync(fd); }
      let offset = 0;
      while (offset < content.byteLength) {
        throwIfToolAborted(undefined, options.signal);
        const { bytesWritten } = await temporary.write(content, offset, content.byteLength - offset, offset);
        if (bytesWritten <= 0 || bytesWritten > content.byteLength - offset) throw new Error('Workspace save made invalid write progress.');
        offset += bytesWritten;
      }
      throwIfToolAborted(undefined, options.signal);
      if (originalFd !== undefined) {
        // Copy only after writing: writes can clear mode bits and security metadata.
        fchownSync(temporary.fd, Number(before!.uid), Number(before!.gid));
        native.copyMetadata(originalFd, temporary.fd);
        fchmodSync(temporary.fd, Number(before!.mode & 0o777n));
        const copied = await temporary.stat({ bigint: true });
        if (copied.uid !== before!.uid || copied.gid !== before!.gid || copied.mode !== before!.mode) {
          throw new WorkspaceSecureMutationUnavailableError('Workspace save could not preserve file ownership and permissions.');
        }
        native.assertNoFlags(temporary.fd);
      } else {
        inheritedAcl?.restore(temporary.fd);
        await temporary.chmod(0o666 & ~process.umask());
      }
      const prepared = fstatSync(temporary.fd, { bigint: true });
      await temporary.sync();
      // Verify the retained directory is still inside the authorized workspace.
      const root = resolve(cwd);
      const realRoot = await realpath(root);
      const parentPath = await realpath(descriptorPath(target.parent.fd)!);
      if (isOutsideRoot(realRoot, parentPath)) throw new WorkspacePathError('path', input);
      await assertNotDenied(root, realRoot, join(parentPath, target.name), input, 'path', policy);
      throwIfToolAborted(undefined, options.signal);
      // No await between this final identity/revision check and the commit syscall.
      const currentFd = native.open(target.parent.fd, target.name, constants.O_RDWR | constants.O_NONBLOCK | noFollowFlag(), 0, true);
      try {
        const current = currentFd === undefined ? undefined : fstatSync(currentFd, { bigint: true });
        options.validate(current);
        if (!sameFileVersion(before, current)) throw new Error(`Workspace file changed during save: ${input}`);
        if (currentFd !== undefined) native.assertNoFlags(currentFd);
        const readyFd = native.open(target.parent.fd, temporaryName, constants.O_RDWR | constants.O_NONBLOCK | noFollowFlag(), 0)!;
        try {
          // Also verifies that the copied ACL permits the actual save caller.
          if (!sameFileVersion(fstatSync(readyFd, { bigint: true }), prepared)) {
            throw new Error('Workspace save temporary entry changed before commit.');
          }
          native.assertNoFlags(readyFd);
          native.rename(target.parent.fd, temporaryName, target.name, before === undefined);
          committed = true;
        } finally { closeSync(readyFd); }
      } finally { if (currentFd !== undefined) closeSync(currentFd); }
      await target.parent.sync();
      return await temporary.stat({ bigint: true });
    } catch (error) {
      primaryFailure = { error };
      throw error;
    } finally {
      const cleanupErrors: unknown[] = [];
      const cleanup = async (operation: () => void | Promise<void>) => {
        try { await operation(); }
        catch (error) { cleanupErrors.push(error); }
      };
      await cleanup(() => {
        if (!committed && temporaryName && temporaryIdentity) {
          native.removeOwnedTemporary(target.parent.fd, temporaryName, temporaryIdentity);
        }
      });
      await cleanup(() => inheritedAcl?.dispose());
      await cleanup(() => temporary?.close());
      await cleanup(() => { if (originalFd !== undefined) closeSync(originalFd); });
      await cleanup(() => target.parent.close());
      if (cleanupErrors.length) {
        const failure = primaryFailure ? primaryFailure.error : cleanupErrors.shift();
        if (cleanupErrors.length) {
          if (!(failure instanceof Error)) throw new AggregateError([failure, ...cleanupErrors], 'Workspace save and cleanup failed.');
          Object.defineProperty(failure, 'cleanupErrors', { value: cleanupErrors, configurable: true });
        }
        throw failure;
      }
    }
  } catch (error) {
    if (committed) throw new WorkspaceSaveCommittedError(error);
    throw error;
  }
}

function sameFileVersion(a: BigIntStats | undefined, b: BigIntStats | undefined): boolean {
  if (!a || !b) return a === b;
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function assertReplaceableFile(stat: BigIntStats): void {
  if (!stat.isFile() || stat.nlink !== 1n || (stat.mode & 0o7000n) !== 0n || stat.uid !== BigInt(process.geteuid!())) {
    throw new WorkspaceSecureMutationUnavailableError('Safe replacement requires a regular, singly-linked file owned by the current user, without special mode bits.');
  }
}

async function requireSaveSubstrate() {
  const substrate = await (saveSubstrate ??= loadSaveSubstrate());
  if (!substrate) throw new WorkspaceSecureMutationUnavailableError('Metadata-preserving workspace saves are unavailable on this platform.');
  return substrate;
}

let saveSubstrate: ReturnType<typeof loadSaveSubstrate> | undefined;

export async function secureWorkspaceSaveSubstrateAvailable(): Promise<boolean> {
  return Boolean(await (saveSubstrate ??= loadSaveSubstrate()));
}

async function loadSaveSubstrate() {
  try {
    if (process.platform === 'darwin') return await loadDarwinSaveSubstrate();
    if (process.platform === 'linux' && process.arch === 'x64') return await loadLinuxSaveSubstrate();
  } catch {
    // Cache an unavailable result, not loader paths or a rejected promise. Reads
    // remain independent; never fall back to truncating the original inode.
  }
  return undefined;
}

async function loadLinuxSaveSubstrate() {
  const { dlopen, FFIType: t, ptr, read } = await import('bun:ffi');
  const library = dlopen('libc.so.6', {
    openat: { args: [t.i32, t.ptr, t.i32, t.i32], returns: t.i32 },
    renameat2: { args: [t.i32, t.ptr, t.i32, t.ptr, t.u32], returns: t.i32 },
    unlinkat: { args: [t.i32, t.ptr, t.i32], returns: t.i32 },
    fstatfs: { args: [t.i32, t.ptr], returns: t.i32 },
    ioctl: { args: [t.i32, t.u64, t.ptr], returns: t.i32 },
    __errno_location: { args: [], returns: t.ptr },
  });
  const s = library.symbols;
  const failure = (operation: string) => {
    const errno = read.i32(s.__errno_location()!);
    const code = getSystemErrorName(-errno);
    return Object.assign(new Error(`${operation}: ${code}`), { code, errno: -errno });
  };
  const openFile = (parent: number, name: string, flags: number, mode: number, allowMissing = false): number | undefined => {
    const bytes = Buffer.from(`${name}\0`);
    const fd = s.openat(parent, ptr(bytes), flags, mode);
    if (fd >= 0) return fd;
    const error = failure('openat workspace save');
    if (allowMissing && error.code === 'ENOENT') return undefined;
    throw error;
  };
  const assertPlainMetadata = (fd: number) => {
    const unsupported = () => new WorkspaceSecureMutationUnavailableError('Linux safe saves require an ext filesystem file without ACLs, extended attributes or special filesystem policies.');
    // glibc 64-bit statfs is 120 bytes. Restrict the filesystem: a successful
    // listxattr alone cannot prove absence of privileged (e.g. trusted.*) attrs.
    const filesystem = Buffer.alloc(120);
    if (s.fstatfs(fd, ptr(filesystem)) < 0 || filesystem.readBigInt64LE(0) !== 0xef53n) throw unsupported();
    const flags = Buffer.alloc(8);
    if (s.ioctl(fd, 0x80086601, ptr(flags)) < 0 || (flags.readBigUInt64LE(0) & ~0x80000n) !== 0n) throw unsupported();
    const policy = Buffer.alloc(28); // struct fsxattr; data nextents is not a policy.
    if (s.ioctl(fd, 0x801c581f, ptr(policy)) < 0 || [0, 4, 12, 16].some((offset) => policy.readUInt32LE(offset) !== 0)) throw unsupported();
    const xattrs = Buffer.alloc(32 + 56); // fiemap header plus one extent.
    xattrs.writeBigUInt64LE(0xffffffffffffffffn, 8);
    xattrs.writeUInt32LE(2, 16); // FIEMAP_FLAG_XATTR, including hidden/in-inode attrs.
    xattrs.writeUInt32LE(1, 24);
    if (s.ioctl(fd, 0xc020660b, ptr(xattrs)) < 0 || xattrs.readUInt32LE(20) !== 0) throw unsupported();
  };
  return {
    open: openFile,
    captureAcl(fd: number) { assertPlainMetadata(fd); return undefined; },
    clearAcl: assertPlainMetadata, // Reject inherited ACLs before any content is written.
    assertNoFlags: assertPlainMetadata,
    copyMetadata(source: number, destination: number) {
      // No metadata to copy in the supported subset. Both inodes must still
      // satisfy it, including attributes introduced during the asynchronous write.
      assertPlainMetadata(source);
      assertPlainMetadata(destination);
    },
    rename(parent: number, source: string, destination: string, exclusive: boolean) {
      const from = Buffer.from(`${source}\0`), to = Buffer.from(`${destination}\0`);
      if (s.renameat2(parent, ptr(from), parent, ptr(to), exclusive ? 1 : 0) < 0) throw failure('renameat workspace save');
    },
    removeOwnedTemporary(parent: number, name: string, expected: BigIntStats) {
      const fd = openFile(parent, name, constants.O_RDONLY | constants.O_NONBLOCK | noFollowFlag(), 0, true);
      if (fd === undefined) return;
      try {
        const current = fstatSync(fd, { bigint: true });
        if (current.dev !== expected.dev || current.ino !== expected.ino) throw new Error('Workspace save temporary entry changed; refusing cleanup.');
        const bytes = Buffer.from(`${name}\0`);
        if (s.unlinkat(parent, ptr(bytes), 0) < 0) throw failure('unlinkat workspace save temporary');
      } finally { closeSync(fd); }
    },
  };
}

async function loadDarwinSaveSubstrate() {
  const { dlopen, FFIType: t, ptr, read } = await import('bun:ffi');
  const library = dlopen('/usr/lib/libSystem.B.dylib', {
    openat: { args: [t.i32, t.ptr, t.i32, t.i32], returns: t.i32 },
    renameatx_np: { args: [t.i32, t.ptr, t.i32, t.ptr, t.u32], returns: t.i32 },
    unlinkat: { args: [t.i32, t.ptr, t.i32], returns: t.i32 },
    fcopyfile: { args: [t.i32, t.i32, t.ptr, t.u32], returns: t.i32 },
    fgetattrlist: { args: [t.i32, t.ptr, t.ptr, t.u64, t.u32], returns: t.i32 },
    acl_init: { args: [t.i32], returns: t.ptr },
    acl_get_fd: { args: [t.i32], returns: t.ptr },
    acl_set_fd: { args: [t.i32, t.ptr], returns: t.i32 },
    acl_free: { args: [t.ptr], returns: t.i32 },
    __error: { args: [], returns: t.ptr },
  });
  const s = library.symbols;
  const failure = (operation: string) => {
    const errno = read.i32(s.__error()!);
    const code = getSystemErrorName(-errno);
    return Object.assign(new Error(`${operation}: ${code}`), { code, errno: -errno });
  };
  const openFile = (parent: number, name: string, flags: number, mode: number, allowMissing = false): number | undefined => {
    const bytes = Buffer.from(`${name}\0`);
    const fd = s.openat(parent, ptr(bytes), flags, mode);
    if (fd >= 0) return fd;
    const error = failure('openat workspace save');
    if (allowMissing && error.code === 'ENOENT') return undefined;
    throw error;
  };
  return {
    open: openFile,
    captureAcl(fd: number) {
      const acl = s.acl_get_fd(fd);
      if (!acl) {
        const error = failure('acl_get_fd workspace save');
        if (error.code === 'ENOENT') return undefined; // No ACL attached to this inode.
        throw error;
      }
      // The duplicate FileHandle retains the same inode after this native fd closes.
      return {
        restore: (targetFd: number) => {
          if (s.acl_set_fd(targetFd, acl) < 0) throw failure('acl_set_fd workspace save inherited ACL');
        },
        dispose: () => { s.acl_free(acl); },
      };
    },
    clearAcl(fd: number) {
      const acl = s.acl_init(0);
      if (!acl) throw failure('acl_init workspace save');
      try {
        if (s.acl_set_fd(fd, acl) < 0) throw failure('acl_set_fd workspace save');
      } finally { s.acl_free(acl); }
    },
    assertNoFlags(fd: number) {
      const attributes = new Uint32Array([5, 0x00040000, 0, 0, 0, 0]); // ATTR_CMN_FLAGS
      const result = new Uint32Array(2);
      if (s.fgetattrlist(fd, ptr(attributes), ptr(result), result.byteLength, 0) < 0) throw failure('fgetattrlist workspace save');
      if (result[0] !== 8 || result[1] !== 0) throw new WorkspaceSecureMutationUnavailableError('Safe replacement does not support file flags.');
    },
    copyMetadata(source: number, destination: number) {
      // COPYFILE_ACL | COPYFILE_XATTR. Set ownership/mode explicitly, never
      // copy source file flags (including immutable) or its old modification time.
      if (s.fcopyfile(source, destination, null, 5) < 0) throw failure('fcopyfile workspace save metadata');
    },
    rename(parent: number, source: string, destination: string, exclusive: boolean) {
      const from = Buffer.from(`${source}\0`), to = Buffer.from(`${destination}\0`);
      if (s.renameatx_np(parent, ptr(from), parent, ptr(to), exclusive ? 4 : 0) < 0) throw failure('renameat workspace save');
    },
    removeOwnedTemporary(parent: number, name: string, expected: BigIntStats) {
      const fd = openFile(parent, name, constants.O_RDONLY | constants.O_NONBLOCK | noFollowFlag(), 0, true);
      if (fd === undefined) return;
      try {
        const current = fstatSync(fd, { bigint: true });
        if (current.dev !== expected.dev || current.ino !== expected.ino) throw new Error('Workspace save temporary entry changed; refusing cleanup.');
        const bytes = Buffer.from(`${name}\0`);
        if (s.unlinkat(parent, ptr(bytes), 0) < 0) throw failure('unlinkat workspace save temporary');
      } finally { closeSync(fd); }
    },
  };
}

export async function createWorkspaceDirectoryNoFollow(
  cwd: string,
  input: string,
  policy: WorkspacePathPolicy = {},
  options: { allowExisting?: boolean } = {},
): Promise<void> {
  const substrate = await requireSecureMutationSubstrate();
  const target = await openMutationTarget(cwd, input, 'path', policy);
  try {
    const name = Buffer.from(`${target.name}\0`);
    const { ptr } = await import('bun:ffi');
    const result = substrate.mkdirAt(target.parent.fd, ptr(name), 0o777 & ~process.umask());
    if (result < 0) {
      if (options.allowExisting && await anchoredDirectoryExists(target.parent.fd, target.name)) return;
      throw new Error(`Failed to create workspace directory: ${input}`);
    }
    if (!await anchoredDirectoryExists(target.parent.fd, target.name)) {
      throw new Error(`Created workspace directory could not be verified: ${input}`);
    }
  } finally {
    await target.parent.close();
  }
}

export async function renameWorkspacePathNoReplace(
  cwd: string,
  source: string,
  destination: string,
  sourcePolicy: WorkspacePathPolicy = {},
  destinationPolicy: WorkspacePathPolicy = sourcePolicy,
): Promise<void> {
  const substrate = await requireSecureMutationSubstrate();
  const sourceTarget = await openMutationTarget(cwd, source, 'path', sourcePolicy);
  let destinationTarget: AnchoredMutationTarget | undefined;
  try {
    destinationTarget = await openMutationTarget(cwd, destination, 'destination', destinationPolicy);
    const sourceName = Buffer.from(`${sourceTarget.name}\0`);
    const destinationName = Buffer.from(`${destinationTarget.name}\0`);
    const { ptr } = await import('bun:ffi');
    const result = substrate.renameNoReplace(
      sourceTarget.parent.fd,
      ptr(sourceName),
      destinationTarget.parent.fd,
      ptr(destinationName),
    );
    if (result < 0) throw new Error(`Failed to move workspace path without replacing an existing destination: ${source}`);
  } finally {
    await destinationTarget?.parent.close();
    await sourceTarget.parent.close();
  }
}

async function openMutationTarget(
  cwd: string,
  input: string,
  label: string,
  policy: WorkspacePathPolicy,
): Promise<AnchoredMutationTarget> {
  const root = resolve(cwd);
  const realRoot = await realpath(root);
  const lexicalTarget = resolveAgainstRoot(root, realRoot, input, label);
  const lexicalParent = dirname(lexicalTarget);
  const realParent = isOutsideRoot(realRoot, lexicalParent)
    ? await canonicalPathInside(root, realRoot, lexicalParent, input, label)
    : await canonicalPathInside(realRoot, realRoot, lexicalParent, input, label);
  const name = basename(lexicalTarget);
  const target = join(realParent, name);
  await assertNotDenied(root, realRoot, target, input, label, policy);
  const parent = await open(realParent, constants.O_RDONLY | directoryFlag() | noFollowFlag());
  try {
    const reference = descriptorPath(parent.fd);
    if (!reference) throw new WorkspaceSecureMutationUnavailableError();
    const openedParent = await realpath(reference);
    if (isOutsideRoot(realRoot, openedParent)) throw new WorkspacePathError(label, input);
    const openedTarget = join(openedParent, name);
    await assertNotDenied(root, realRoot, openedTarget, input, label, policy);
    return { parent, name };
  } catch (error) {
    await parent.close();
    throw error;
  }
}

async function anchoredDirectoryExists(parentFd: number, name: string): Promise<boolean> {
  const fd = await openAt(parentFd, name, constants.O_RDONLY | directoryFlag() | noFollowFlag(), 0);
  if (fd === undefined) throw new WorkspaceSecureMutationUnavailableError();
  if (fd < 0) return false;
  closeSync(fd);
  return true;
}

type MkdirAt = (directoryFd: number, path: Pointer, mode: number) => number;
type RenameNoReplace = (sourceFd: number, sourcePath: Pointer, destinationFd: number, destinationPath: Pointer) => number;

interface SecureMutationSubstrate {
  mkdirAt: MkdirAt;
  renameNoReplace: RenameNoReplace;
}

let secureMutationSubstrate: Promise<SecureMutationSubstrate | undefined> | undefined;

async function requireSecureMutationSubstrate(): Promise<SecureMutationSubstrate> {
  const substrate = await (secureMutationSubstrate ??= loadSecureMutationSubstrate());
  if (!substrate) throw new WorkspaceSecureMutationUnavailableError();
  return substrate;
}

async function loadSecureMutationSubstrate(): Promise<SecureMutationSubstrate | undefined> {
  if (!await secureWorkspaceFileSubstrateAvailable()) return undefined;
  try {
    const { dlopen, FFIType } = await import('bun:ffi');
    if (process.platform === 'linux') {
      const library = dlopen('libc.so.6', {
        mkdirat: { args: [FFIType.i32, FFIType.cstring, FFIType.i32], returns: FFIType.i32 },
        renameat2: {
          args: [FFIType.i32, FFIType.cstring, FFIType.i32, FFIType.cstring, FFIType.i32],
          returns: FFIType.i32,
        },
      });
      return {
        mkdirAt: library.symbols.mkdirat as MkdirAt,
        renameNoReplace: (sourceFd, sourcePath, destinationFd, destinationPath) =>
          library.symbols.renameat2(sourceFd, sourcePath, destinationFd, destinationPath, 1),
      };
    }
    const library = dlopen('/usr/lib/libSystem.B.dylib', {
      mkdirat: { args: [FFIType.i32, FFIType.cstring, FFIType.i32], returns: FFIType.i32 },
      renameatx_np: {
        args: [FFIType.i32, FFIType.cstring, FFIType.i32, FFIType.cstring, FFIType.i32],
        returns: FFIType.i32,
      },
    });
    return {
      mkdirAt: library.symbols.mkdirat as MkdirAt,
      renameNoReplace: (sourceFd, sourcePath, destinationFd, destinationPath) =>
        library.symbols.renameatx_np(sourceFd, sourcePath, destinationFd, destinationPath, 0x00000004),
    };
  } catch {
    return undefined;
  }
}
