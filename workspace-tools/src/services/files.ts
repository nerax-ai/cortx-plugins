import { lstat, readdir, realpath, type FileHandle } from 'node:fs/promises';
import { constants, type BigIntStats } from 'node:fs';
import { basename, join, relative } from 'node:path';
import type { WorkspaceFileEntry, WorkspaceSearchMatch } from '@cortx-ai/sdk';
import {
  createWorkspaceDirectoryNoFollow,
  isWorkspacePathError,
  openWorkspaceFileNoFollow,
  replaceWorkspaceFileNoFollow,
  renameWorkspacePathNoReplace,
  resolveWorkspacePathWithPolicy,
} from '../path-safety.js';
import { throwIfToolAborted } from '../signals.js';
import { globToRegExp } from '../search.js';
import type { WorkspaceServicePolicy } from './policy.js';

const MAX_SEARCH_FILE_BYTES = 1024 * 1024;

// One conservative queue per JS realm, including separately loaded package copies.
// It coordinates Cortx writers, not external processes or independent workers.
const mutationQueueKey = Symbol.for('@cortx-ai/workspace-tools/mutation-queue/v1');
function mutate<T>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
  const shared = globalThis as typeof globalThis & { [mutationQueueKey]?: Promise<void> };
  const result = (shared[mutationQueueKey] ?? Promise.resolve()).then(() => {
    throwIfAborted(signal);
    return operation();
  });
  shared[mutationQueueKey] = result.then(() => {}, () => {});
  return result;
}

export class WorkspaceFileService {
  readonly #root: string;
  readonly #policy: WorkspaceServicePolicy;
  readonly #mutationPolicy: WorkspaceServicePolicy;
  readonly #trashPath = '.cortx-trash';

  constructor(root: string, policy: WorkspaceServicePolicy) {
    this.#root = root;
    this.#mutationPolicy = policy;
    this.#policy = {
      ...policy,
      deniedPaths: [...new Set([...policy.deniedPaths, join(root, this.#trashPath)])],
    };
  }

  async resolve(path: string): Promise<string> {
    return resolveWorkspacePathWithPolicy(this.#root, path, 'path', this.#policy);
  }

  async readText(path: string, signal?: AbortSignal, maxBytes?: number): Promise<string> {
    return (await this.readBinary(path, signal, maxBytes)).content.toString('utf8');
  }

  async readBinary(
    path: string,
    signal?: AbortSignal,
    maxBytes?: number,
  ): Promise<{ content: Buffer; revision: string; size: number; truncated: boolean }> {
    throwIfAborted(signal);
    const handle = await openWorkspaceFileNoFollow(this.#root, path, constants.O_RDONLY, this.#policy);
    try {
      const before = await handle.stat({ bigint: true });
      const bytesToRead = maxBytes === undefined
        ? undefined
        : Number(before.size < BigInt(maxBytes) ? before.size : BigInt(maxBytes));
      const content = bytesToRead === undefined
        ? await handle.readFile()
        : await readPrefix(handle, bytesToRead);
      const after = await handle.stat({ bigint: true });
      throwIfAborted(signal);
      const expectedBytes = bytesToRead === undefined ? before.size : BigInt(bytesToRead);
      if (revision(before) !== revision(after) || BigInt(content.byteLength) !== expectedBytes) {
        throw new WorkspaceRevisionConflictError(path, revision(before), revision(after));
      }
      return {
        content,
        revision: revision(after),
        size: Number(after.size),
        truncated: after.size > BigInt(content.byteLength),
      };
    } finally {
      await handle.close();
    }
  }

  async writeText(path: string, content: string, signal?: AbortSignal): Promise<number> {
    return (await this.writeBinary(path, Buffer.from(content, 'utf8'), undefined, signal)).bytesWritten;
  }

  async replaceText(path: string, oldText: string, newText: string, signal?: AbortSignal): Promise<{ before: string; after: string }> {
    return mutate(signal, async () => {
      const snapshot = await this.readBinary(path, signal);
      const before = snapshot.content.toString('utf8');
      if (!before.includes(oldText)) throw new Error(`Text not found in ${path}`);
      if (before.indexOf(oldText) !== before.lastIndexOf(oldText)) {
        throw new Error(`Text is not unique in ${path}; provide a more specific oldText.`);
      }
      const after = before.replace(oldText, () => newText);
      await this.#saveBinary(path, Buffer.from(after, 'utf8'), snapshot.revision, signal);
      return { before, after };
    });
  }

  async inspect(path: string, signal?: AbortSignal): Promise<WorkspaceFileMetadata> {
    return this.#inspect(path, signal, this.#policy);
  }

  async createDirectory(path: string, signal?: AbortSignal): Promise<WorkspaceFileMetadata> {
    return mutate(signal, async () => {
      await createWorkspaceDirectoryNoFollow(this.#root, path, this.#policy);
      return this.#inspect(path, undefined, this.#policy);
    });
  }

  async move(
    path: string,
    destination: string,
    expectedRevision?: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceFileMetadata> {
    return mutate(signal, async () => {
      const current = await this.#inspect(path, signal, this.#policy);
      assertRevision(path, expectedRevision, current.revision);
      throwIfAborted(signal);
      await renameWorkspacePathNoReplace(this.#root, path, destination, this.#policy);
      return this.#inspect(destination, undefined, this.#policy);
    });
  }

  async trash(path: string, expectedRevision?: string, signal?: AbortSignal): Promise<{ trashId: string }> {
    return mutate(signal, async () => {
      const current = await this.#inspect(path, signal, this.#policy);
      assertRevision(path, expectedRevision, current.revision);
      await createWorkspaceDirectoryNoFollow(this.#root, this.#trashPath, this.#mutationPolicy, { allowExisting: true });
      throwIfAborted(signal);
      const trashId = crypto.randomUUID();
      const destination = join(this.#trashPath, `${trashId}-${basename(path)}`);
      await renameWorkspacePathNoReplace(this.#root, path, destination, this.#policy, this.#mutationPolicy);
      return { trashId };
    });
  }

  async writeBinary(
    path: string,
    content: Uint8Array,
    expectedRevision?: string,
    signal?: AbortSignal,
  ): Promise<{ bytesWritten: number; revision: string }> {
    return mutate(signal, () => this.#saveBinary(path, content, expectedRevision, signal));
  }

  // Unqueued core: read-modify-write calls this while already holding the queue.
  async #saveBinary(path: string, content: Uint8Array, expectedRevision?: string, signal?: AbortSignal): Promise<{ bytesWritten: number; revision: string }> {
    throwIfAborted(signal);
    const after = await replaceWorkspaceFileNoFollow(this.#root, path, content, this.#policy, {
      signal,
      validate: (stat) => {
        if (expectedRevision !== undefined && !stat) throw new WorkspaceRevisionConflictError(path, expectedRevision, 'missing');
        assertRevision(path, expectedRevision, stat ? revision(stat) : 'missing');
      },
    });
    return { bytesWritten: content.byteLength, revision: revision(after) };
  }

  async list(path = '.', signal?: AbortSignal): Promise<WorkspaceFileEntry[]> {
    throwIfAborted(signal);
    const target = await this.resolve(path);
    const entries = await readdir(target, { withFileTypes: true });
    const realRoot = await realpath(this.#root);
    throwIfAborted(signal);
    const visible: WorkspaceFileEntry[] = [];
    for (const entry of entries) {
      const entryPath = relative(realRoot, join(target, entry.name)) || entry.name;
      try {
        await resolveWorkspacePathWithPolicy(this.#root, entryPath, 'path', this.#policy);
      } catch (error) {
        if (isWorkspacePathError(error)) continue;
        throw error;
      }
      visible.push({
        name: entry.name,
        path: entryPath,
        kind: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : entry.isSymbolicLink() ? 'symlink' : 'other',
      });
    }
    return visible;
  }

  async find(pattern: string, path = '.', signal?: AbortSignal): Promise<string[]> {
    const matcher = globToRegExp(pattern);
    const files = await this.#files(path, signal);
    const realRoot = await realpath(this.#root);
    return files
      .filter((file) => matcher.test(basename(file)))
      .map((file) => relative(realRoot, file) || basename(file))
      .sort();
  }

  async search(pattern: string, path = '.', glob = '*', signal?: AbortSignal, limit = 2_000): Promise<WorkspaceSearchMatch[]> {
    const regex = new RegExp(pattern);
    const include = globToRegExp(glob);
    const matches: WorkspaceSearchMatch[] = [];
    const realRoot = await realpath(this.#root);
    for (const file of await this.#files(path, signal)) {
      throwIfAborted(signal);
      if (!include.test(basename(file))) continue;
      const read = await this.readBinary(relative(realRoot, file), signal, MAX_SEARCH_FILE_BYTES);
      const searchable = searchableUtf8(read.content);
      if (searchable === undefined) continue;
      const lines = searchable.split('\n');
      for (let index = 0; index < lines.length; index++) {
        if (regex.test(lines[index]!)) {
          matches.push({ path: relative(realRoot, file), line: index + 1, text: lines[index] });
          if (matches.length >= limit) return matches;
        }
        regex.lastIndex = 0;
      }
    }
    return matches;
  }

  async #files(path: string, signal?: AbortSignal): Promise<string[]> {
    const start = await this.resolve(path);
    const files: string[] = [];
    const walk = async (target: string): Promise<void> => {
      throwIfAborted(signal);
      const stat = await lstat(target);
      if (stat.isSymbolicLink()) return;
      if (stat.isDirectory()) {
        for (const entry of await readdir(target)) {
          const child = join(target, entry);
          try {
            await resolveWorkspacePathWithPolicy(this.#root, child, 'path', this.#policy);
          } catch (error) {
            if ((error as { code?: string }).code === 'workspace_path_denied') continue;
            throw error;
          }
          await walk(child);
        }
      } else if (stat.isFile()) {
        files.push(target);
      }
    };
    await walk(start);
    return files;
  }

  async #inspect(
    path: string,
    signal: AbortSignal | undefined,
    policy: WorkspaceServicePolicy,
  ): Promise<WorkspaceFileMetadata> {
    throwIfAborted(signal);
    const handle = await openWorkspaceFileNoFollow(this.#root, path, constants.O_RDONLY, policy);
    try {
      const stat = await handle.stat({ bigint: true });
      const canonical = await resolveWorkspacePathWithPolicy(this.#root, path, 'path', policy);
      const realRoot = await realpath(this.#root);
      throwIfAborted(signal);
      return {
        path: relative(realRoot, canonical) || '.',
        kind: stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : stat.isSymbolicLink() ? 'symlink' : 'other',
        ...(stat.isFile() ? { size: Number(stat.size) } : {}),
        revision: revision(stat),
        modifiedAt: Number(stat.mtimeMs),
      };
    } finally {
      await handle.close();
    }
  }
}

async function readPrefix(handle: FileHandle, maximumBytes: number): Promise<Buffer> {
  if (maximumBytes <= 0) return Buffer.alloc(0);
  const content = Buffer.allocUnsafe(maximumBytes);
  let offset = 0;
  while (offset < maximumBytes) {
    const { bytesRead } = await handle.read(content, offset, maximumBytes - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return content.subarray(0, offset);
}

function searchableUtf8(content: Buffer): string | undefined {
  if (content.includes(0)) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(content);
  } catch {
    return undefined;
  }
}

export interface WorkspaceFileMetadata {
  path: string;
  kind: WorkspaceFileEntry['kind'];
  size?: number;
  revision: string;
  modifiedAt: number;
}

export class WorkspaceRevisionConflictError extends Error {
  readonly code = 'revision_conflict' as const;
  readonly retryable = true;
  readonly details: { path: string; expectedRevision: string; currentRevision: string };

  constructor(path: string, expectedRevision: string, currentRevision: string) {
    super(`Workspace entry changed; refresh and retry: ${path}`);
    this.name = 'WorkspaceRevisionConflictError';
    this.details = { path, expectedRevision, currentRevision };
  }
}

function assertRevision(path: string, expected: string | undefined, current: string): void {
  if (expected !== undefined && expected !== current) throw new WorkspaceRevisionConflictError(path, expected, current);
}

function revision(stat: BigIntStats): string {
  return `fs-v1:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function throwIfAborted(signal?: AbortSignal): void {
  throwIfToolAborted(undefined, signal);
}
