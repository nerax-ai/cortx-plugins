import {
  WORKSPACE_CAPABILITY_PROTOCOL_VERSION,
  WorkspaceCapabilityError,
  type WorkspaceCapabilityProvider,
  type WorkspaceContentProvenance,
  type WorkspaceProviderBoundary,
  type WorkspaceProviderHandshakeRequest,
  type WorkspaceRequestContext,
} from '@cortx-ai/sdk';
import { createRestrictedRunner, type RestrictedRunner } from '../restricted-runner/index.js';
import {
  secureWorkspaceFileSubstrateAvailable,
  secureWorkspaceSaveSubstrateAvailable,
  WorkspaceSecureMutationUnavailableError,
} from '../path-safety.js';
import { WorkspaceFileService } from './files.js';
import { WorkspaceGitService } from './git.js';
import { WorkspaceBrowserService } from './browser.js';
import { WorkspaceProcessService } from './process.js';
import type { WorkspaceServicePolicy } from './policy.js';

const MAX_WORKSPACE_TRANSFER_BYTES = 16 * 1024 * 1024;

export class WorkspaceToolsProvider implements WorkspaceCapabilityProvider {
  readonly #boundary: WorkspaceProviderBoundary;
  readonly #files: WorkspaceFileService;
  readonly #git: WorkspaceGitService;
  readonly #browser: WorkspaceBrowserService;
  readonly #processes: WorkspaceProcessService;
  readonly #runner: RestrictedRunner;
  readonly #controller = new AbortController();

  private constructor(boundary: WorkspaceProviderBoundary, policy: WorkspaceServicePolicy, runner: RestrictedRunner) {
    this.#boundary = boundary;
    this.#files = new WorkspaceFileService(boundary.root, policy);
    this.#git = new WorkspaceGitService(runner);
    this.#runner = runner;
    this.#processes = new WorkspaceProcessService(runner);
    this.#browser = new WorkspaceBrowserService(this.#processes);
  }

  static async create(
    boundary: WorkspaceProviderBoundary,
    policy: WorkspaceServicePolicy,
    runner?: RestrictedRunner,
  ): Promise<WorkspaceToolsProvider> {
    runner ??= await createRestrictedRunner({ root: boundary.root, ...policy });
    return new WorkspaceToolsProvider(boundary, policy, runner);
  }

  async handshake(_request: WorkspaceProviderHandshakeRequest) {
    return {
      providerId: '@cortx-ai/workspace-tools',
      providerVersion: '0.2.0',
      protocolVersion: WORKSPACE_CAPABILITY_PROTOCOL_VERSION,
      compatibleSince: 1,
      capabilities: [
        await this.#secureFileCapability('files'),
        this.#restrictedCommandCapability('git', 2),
        this.#restrictedCommandCapability('terminal', 2),
        { id: 'browser-preview' as const, version: 2 },
        await this.#secureFileCapability('artifact'),
      ],
      platform: { ...this.#runner.support, available: true },
      health: { state: 'healthy' as const },
    };
  }

  async listDirectory(request: Parameters<WorkspaceCapabilityProvider['listDirectory']>[0]) {
    this.#authorize(request, 'workspace.read');
    const entries = await this.#files.list(request.path, this.#signal(request.signal));
    const limit = Math.max(1, Math.min(request.limit ?? 500, 2_000));
    const offset = request.cursor ? parseCursor(request.cursor) : 0;
    const page = entries.slice(offset, offset + limit);
    const enriched = await Promise.all(page.map(async (entry) => {
      if (entry.kind === 'symlink' || entry.kind === 'other') return entry;
      const metadata = await this.#fileOperation('files', () => this.#files.inspect(entry.path, this.#signal(request.signal)));
      return {
        ...entry,
        size: metadata.size,
        revision: metadata.revision,
        mediaType: metadata.kind === 'file' ? mediaType(entry.path) : undefined,
        modifiedAt: metadata.modifiedAt,
      };
    }));
    return {
      entries: enriched,
      nextCursor: offset + page.length < entries.length ? String(offset + page.length) : undefined,
      provenance: provenance('workspace-file', request, request.path),
    };
  }

  async readText(request: Parameters<WorkspaceCapabilityProvider['readText']>[0]) {
    this.#authorize(request, 'workspace.read');
    const signal = this.#signal(request.signal);
    const maxBytes = optionalPositiveInteger(request.maxBytes, 'maxBytes');
    const read = await this.#fileOperation('files', () => this.#files.readBinary(request.path, signal, maxBytes));
    const lines = read.content.toString('utf8').split('\n');
    const offset = Math.max(0, (request.offset ?? 1) - 1);
    const limit = Math.max(1, Math.min(request.limit ?? 2_000, 10_000));
    const end = Math.min(offset + limit, lines.length);
    return {
      content: lines.slice(offset, end).join('\n'),
      size: read.size,
      truncated: read.truncated || offset > 0 || end < lines.length,
      revision: read.revision,
      mediaType: mediaType(request.path),
      provenance: provenance('workspace-file', request, request.path),
    };
  }

  async writeText(request: Parameters<WorkspaceCapabilityProvider['writeText']>[0]) {
    this.#authorize(request, 'workspace.write');
    const signal = this.#signal(request.signal);
    const result = await this.#fileOperation('files', () => this.#files.writeBinary(request.path, Buffer.from(request.content, 'utf8'), undefined, signal));
    return { ...result, provenance: provenance('workspace-file', request, request.path) };
  }

  async replaceText(request: Parameters<WorkspaceCapabilityProvider['replaceText']>[0]) {
    this.#authorize(request, 'workspace.write');
    await this.#fileOperation('files', () => this.#files.replaceText(request.path, request.oldText, request.newText, this.#signal(request.signal)));
    return { replacements: 1, provenance: provenance('workspace-file', request, request.path) };
  }

  async search(request: Parameters<WorkspaceCapabilityProvider['search']>[0]) {
    this.#authorize(request, 'workspace.read');
    const matches = await this.#files.search(
      request.pattern,
      request.path ?? '.',
      request.glob ?? '*',
      this.#signal(request.signal),
      Math.max(1, Math.min(request.limit ?? 2_000, 2_000)),
    );
    return { matches, provenance: provenance('workspace-file', request, request.path) };
  }

  async gitStatus(request: WorkspaceRequestContext) {
    this.#authorize(request, 'workspace.read');
    this.#requireRestrictedCommandCapability('git');
    return { ...(await this.#git.status(this.#signal(request.signal))), provenance: provenance('git', request) };
  }

  async gitBranches(request: Parameters<WorkspaceCapabilityProvider['gitBranches']>[0]) {
    this.#authorize(request, 'workspace.read');
    this.#requireRestrictedCommandCapability('git');
    return { branches: await this.#git.branches(this.#signal(request.signal)), provenance: provenance('git', request) };
  }

  async gitLog(request: Parameters<WorkspaceCapabilityProvider['gitLog']>[0]) {
    this.#authorize(request, 'workspace.read');
    this.#requireRestrictedCommandCapability('git');
    return { commits: await this.#git.log(request.limit, this.#signal(request.signal)), provenance: provenance('git', request) };
  }

  async gitDiff(request: Parameters<WorkspaceCapabilityProvider['gitDiff']>[0]) {
    this.#authorize(request, 'workspace.read');
    this.#requireRestrictedCommandCapability('git');
    return {
      ...(await this.#git.diff({
        path: request.path,
        base: request.base,
        staged: request.staged,
        contextLines: request.contextLines,
        signal: this.#signal(request.signal),
      })),
      provenance: provenance('git', request, request.path),
    };
  }

  async gitMutate(request: Parameters<WorkspaceCapabilityProvider['gitMutate']>[0]) {
    this.#authorize(request, 'workspace.write');
    this.#requireRestrictedCommandCapability('git');
    return {
      ...(await this.#git.mutate({
        action: request.action,
        expectedRevision: request.expectedRevision,
        paths: request.paths,
        message: request.message,
        target: request.target,
        remote: request.remote,
        refspec: request.refspec,
        force: request.force,
        signal: this.#signal(request.signal),
      })),
      provenance: provenance('git', request),
    };
  }

  async runTerminal(request: Parameters<WorkspaceCapabilityProvider['runTerminal']>[0]) {
    this.#authorize(request, 'process.spawn');
    this.#requireRestrictedCommandCapability('terminal');
    if (request.network && JSON.stringify(request.network) !== JSON.stringify(this.#boundary.network)) {
      throw new Error('Terminal network policy exceeds the destination-bound workspace authorization');
    }
    const result = await this.#runner.run({
      command: request.command,
      timeoutMs: Math.max(1, Math.min(request.timeoutMs ?? 120_000, 15 * 60_000)),
      signal: this.#signal(request.signal),
    });
    return { ...result, provenance: provenance('terminal', request) };
  }

  async describePreview(request: Parameters<WorkspaceCapabilityProvider['describePreview']>[0]) {
    this.#authorize(request, 'workspace.read');
    const described = await this.#browser.describe(request.url, request.providerProcessId);
    return { ...described, provenance: { ...described.provenance, commandId: request.commandId } };
  }

  async startProcess(request: Parameters<NonNullable<WorkspaceCapabilityProvider['startProcess']>>[0]) {
    this.#authorize(request, 'process.spawn');
    this.#requireRestrictedCommandCapability('terminal');
    if (request.network && JSON.stringify(request.network) !== JSON.stringify(this.#boundary.network)) {
      throw new Error('Process network policy exceeds the destination-bound workspace authorization');
    }
    const result = await this.#processes.start({
      processId: request.processId,
      commandId: request.commandId,
      command: request.command,
      timeoutMs: Math.max(1, Math.min(request.timeoutMs ?? 15 * 60_000, 24 * 60 * 60_000)),
      signal: this.#signal(request.signal),
    });
    return { ...result, provenance: provenance('terminal', request) };
  }

  async readProcess(request: Parameters<NonNullable<WorkspaceCapabilityProvider['readProcess']>>[0]) {
    this.#authorize(request, 'workspace.read');
    const result = await this.#processes.read(request.processId, {
      after: request.after,
      limit: request.limit,
      generation: request.generation,
    });
    return { ...result, provenance: provenance('terminal', request) };
  }

  async writeProcessInput(request: Parameters<NonNullable<WorkspaceCapabilityProvider['writeProcessInput']>>[0]) {
    this.#authorize(request, 'process.signal');
    const result = await this.#processes.input(request.processId, request.input, { commandId: request.commandId });
    return { ...result, provenance: provenance('terminal', request) };
  }

  async cancelProcess(request: Parameters<NonNullable<WorkspaceCapabilityProvider['cancelProcess']>>[0]) {
    this.#authorize(request, 'process.signal');
    const result = await this.#processes.cancel(request.processId, { commandId: request.commandId });
    return { ...result, provenance: provenance('terminal', request) };
  }

  async readArtifact(request: Parameters<WorkspaceCapabilityProvider['readArtifact']>[0]) {
    this.#authorize(request, 'workspace.read');
    const maxBytes = optionalPositiveInteger(request.maxBytes, 'maxBytes');
    const value = await this.#fileOperation('artifact', () => this.#files.readBinary(
      request.path,
      this.#signal(request.signal),
      maxBytes,
    ));
    return {
      content: value.content.toString('base64'),
      encoding: 'base64' as const,
      mediaType: mediaType(request.path),
      size: value.size,
      truncated: value.truncated,
      revision: value.revision,
      provenance: provenance('artifact', request, request.path),
    };
  }

  async inspectPath(request: Parameters<NonNullable<WorkspaceCapabilityProvider['inspectPath']>>[0]) {
    this.#authorize(request, 'workspace.read');
    const metadata = await this.#fileOperation('files', () => this.#files.inspect(request.path, this.#signal(request.signal)));
    return {
      ...metadata,
      mediaType: metadata.kind === 'file' ? mediaType(request.path) : undefined,
      provenance: provenance('workspace-file', request, request.path),
    };
  }

  async createDirectory(request: Parameters<NonNullable<WorkspaceCapabilityProvider['createDirectory']>>[0]) {
    this.#authorize(request, 'workspace.write');
    const metadata = await this.#fileOperation('files', () => this.#files.createDirectory(request.path, this.#signal(request.signal)));
    return { revision: metadata.revision, provenance: provenance('workspace-file', request, request.path) };
  }

  async movePath(request: Parameters<NonNullable<WorkspaceCapabilityProvider['movePath']>>[0]) {
    this.#authorize(request, 'workspace.write');
    const metadata = await this.#fileOperation('files', () => this.#files.move(
      request.path,
      request.destination,
      request.expectedRevision,
      this.#signal(request.signal),
    ));
    return {
      path: metadata.path,
      revision: metadata.revision,
      provenance: provenance('workspace-file', request, metadata.path),
    };
  }

  async trashPath(request: Parameters<NonNullable<WorkspaceCapabilityProvider['trashPath']>>[0]) {
    this.#authorize(request, 'workspace.write');
    const result = await this.#fileOperation('files', () => this.#files.trash(
      request.path,
      request.expectedRevision,
      this.#signal(request.signal),
    ));
    return { ...result, provenance: provenance('workspace-file', request, request.path) };
  }

  async writeArtifact(request: Parameters<NonNullable<WorkspaceCapabilityProvider['writeArtifact']>>[0]) {
    this.#authorize(request, 'workspace.write');
    const content = decodeBase64(request.contentBase64, MAX_WORKSPACE_TRANSFER_BYTES);
    const result = await this.#fileOperation('artifact', () => this.#files.writeBinary(
      request.path,
      content,
      request.expectedRevision,
      this.#signal(request.signal),
    ));
    return { ...result, provenance: provenance('artifact', request, request.path) };
  }

  async close(reason?: unknown): Promise<void> {
    this.#controller.abort(reason);
    await this.#processes.close(reason);
    await this.#runner.close(reason);
  }

  #authorize(request: WorkspaceRequestContext, capability: string): void {
    if (request.boundary.root !== this.#boundary.root || request.boundary.realRoot !== this.#boundary.realRoot) {
      throw new Error('Workspace provider boundary mismatch');
    }
    if (!request.actor.capabilities.includes(capability)) throw new Error(`Actor lacks ${capability}`);
  }

  #signal(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([this.#controller.signal, signal]) : this.#controller.signal;
  }

  #restrictedCommandCapability(id: 'git' | 'terminal', version = 1) {
    return {
      id,
      version,
      available: this.#runner.support.available,
      isolation: this.#runner.support.isolation,
      reason: this.#runner.support.reason,
      repair: this.#runner.support.available ? 'none' as const : 'repair-platform' as const,
    };
  }

  async #secureFileCapability(id: 'files' | 'artifact') {
    const available = await secureWorkspaceFileSubstrateAvailable();
    const savesAvailable = available && await secureWorkspaceSaveSubstrateAvailable();
    return {
      id,
      version: 1,
      available,
      ...(available ? {
        // The existing capability is not an operation-level read-only protocol.
        // Keep safe reads usable and expose bounded diagnostic information.
        reason: !savesAvailable
          ? 'Safe reads remain available. Content saves are unavailable on this platform.'
          : process.platform === 'linux'
            ? 'Content saves require supported ext filesystem files without ACLs, extended attributes or special filesystem policies; unsupported targets are rejected without truncation.'
            : undefined,
      } : {
        isolation: 'unavailable' as const,
        reason: 'Secure handle-relative workspace file operations are unavailable on this platform.',
        repair: 'repair-platform' as const,
      }),
    };
  }

  async #fileOperation<T>(capability: 'files' | 'artifact', operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof WorkspaceSecureMutationUnavailableError) {
        throw new WorkspaceCapabilityError(capability, error.message, 'repair-platform');
      }
      throw error;
    }
  }

  #requireRestrictedCommandCapability(capability: 'git' | 'terminal'): void {
    if (this.#runner.support.available) return;
    throw new WorkspaceCapabilityError(
      capability,
      this.#runner.support.reason ?? `Restricted ${capability} isolation is unavailable on this platform.`,
    );
  }
}

function provenance(
  source: WorkspaceContentProvenance['source'],
  request: WorkspaceRequestContext,
  path?: string,
): WorkspaceContentProvenance {
  return { source, trust: 'untrusted', path, commandId: request.commandId };
}

function parseCursor(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error('Invalid workspace directory cursor');
  return parsed;
}

function mediaType(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'text/markdown';
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (/\.(txt|ts|tsx|js|jsx|mjs|cjs|css|scss|py|rs|go|java|kt|swift|sh|zsh|bash|log|toml|yaml|yml|xml|csv)$/i.test(lower)) {
    return 'text/plain';
  }
  return 'application/octet-stream';
}

function decodeBase64(value: string, maximumBytes: number): Buffer {
  const maximumEncodedLength = Math.ceil(maximumBytes / 3) * 4;
  if (value.length > maximumEncodedLength) throw new Error(`Artifact exceeds the ${maximumBytes} byte limit`);
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error('Artifact contentBase64 must be valid base64');
  }
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const bytes = (value.length / 4) * 3 - padding;
  if (bytes > maximumBytes) throw new Error(`Artifact exceeds the ${maximumBytes} byte limit`);
  return Buffer.from(value, 'base64');
}

function optionalPositiveInteger(value: number | undefined, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${field} must be a positive integer`);
  return value;
}
