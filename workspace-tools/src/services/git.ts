import { createHash } from 'node:crypto';
import type {
  WorkspaceGitBranch,
  WorkspaceGitBranchState,
  WorkspaceGitCommit,
  WorkspaceGitDiffFile,
  WorkspaceGitDiffHunk,
  WorkspaceGitDiffLine,
  WorkspaceGitMutationAction,
} from '@cortx-ai/sdk';
import type { RestrictedCommandResult, RestrictedRunner } from '../restricted-runner/index.js';

const GIT = '/usr/bin/git';
const MAX_GIT_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_COMMIT_MESSAGE_BYTES = 64 * 1024;

export type WorkspaceGitServiceErrorCode =
  | 'git_failed'
  | 'invalid_request'
  | 'not_git_repository'
  | 'revision_conflict';

export class WorkspaceGitServiceError extends Error {
  readonly code: WorkspaceGitServiceErrorCode;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    code: WorkspaceGitServiceErrorCode,
    message: string,
    options: { retryable?: boolean; details?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = 'WorkspaceGitServiceError';
    this.code = code;
    this.retryable = options.retryable ?? code === 'revision_conflict';
    this.details = options.details;
  }
}

export interface WorkspaceGitStatusResult {
  revision: string;
  branch: WorkspaceGitBranchState;
  entries: Array<{ path: string; oldPath?: string; index: string; workingTree: string; conflicted?: boolean }>;
}

export interface WorkspaceGitDiffInput {
  path?: string;
  base?: string;
  staged?: boolean;
  contextLines?: number;
  signal?: AbortSignal;
}

export interface WorkspaceGitMutationInput {
  action: WorkspaceGitMutationAction;
  expectedRevision: string;
  paths?: string[];
  message?: string;
  target?: string;
  remote?: string;
  refspec?: string;
  force?: boolean;
  signal?: AbortSignal;
}

export class WorkspaceGitService {
  readonly #runner: RestrictedRunner;

  constructor(runner: RestrictedRunner) {
    this.#runner = runner;
  }

  async status(signal?: AbortSignal): Promise<WorkspaceGitStatusResult> {
    const output = await this.#run(`${GIT} status --porcelain=v2 --branch --untracked-files=all`, signal);
    const parsed = parseStatus(output);
    const contentFingerprint = await this.#contentFingerprint(parsed.entries, signal);
    return { ...parsed, revision: revisionForStatus(output, contentFingerprint) };
  }

  async branches(signal?: AbortSignal): Promise<WorkspaceGitBranch[]> {
    const output = await this.#run(
      `${GIT} branch --no-color --format='%(refname:short)%09%(HEAD)%09%(upstream:short)'`,
      signal,
    );
    return output.split('\n').filter(Boolean).map((line) => {
      const [name = '', current = '', upstream = ''] = line.split('\t');
      return { name, current: current === '*', ...(upstream ? { upstream } : {}) };
    }).filter((branch) => branch.name.length > 0);
  }

  async log(limit = 50, signal?: AbortSignal): Promise<WorkspaceGitCommit[]> {
    const bounded = Math.max(1, Math.min(positiveInteger(limit, 'limit'), 200));
    const output = await this.#run(
      `${GIT} log -n ${bounded} --date=iso-strict --format='%H%x09%h%x09%an%x09%aI%x09%s'`,
      signal,
      { allowEmptyRepository: true },
    );
    return output.split('\n').filter(Boolean).map((line) => {
      const [oid = '', shortOid = '', author = '', authoredAt = '', ...subject] = line.split('\t');
      return { oid, shortOid, author, authoredAt, subject: subject.join('\t') };
    }).filter((commit) => commit.oid.length > 0);
  }

  async diff(input: WorkspaceGitDiffInput): Promise<{ files: WorkspaceGitDiffFile[] }> {
    const contextLines = Math.max(0, Math.min(input.contextLines ?? 3, 20));
    const args = [
      `${GIT} diff`,
      '--no-ext-diff',
      '--no-color',
      '--find-renames',
      `--unified=${contextLines}`,
    ];
    if (input.staged) args.push('--cached');
    else args.push(validateGitRef(input.base ?? 'HEAD', 'base'));
    if (input.path) args.push('--', shellQuote(validatePath(input.path)));
    const output = await this.#run(args.join(' '), input.signal, { allowEmptyRepository: true });
    if (input.staged) return { files: parseUnifiedDiff(output) };

    const requestedPath = input.path ? validatePath(input.path) : undefined;
    const untracked = parseNullTerminatedPaths(
      await this.#run(`${GIT} ls-files --others --exclude-standard -z`, input.signal),
    )
      .map(validatePath)
      .filter((path) => !requestedPath || path === requestedPath || path.startsWith(`${requestedPath}/`));
    const parts = [output];
    let totalBytes = Buffer.byteLength(output, 'utf8');
    for (const path of untracked) {
      const untrackedDiff = await this.#run(
        `${GIT} diff --no-ext-diff --no-color --binary --no-index --unified=${contextLines} -- /dev/null ${shellQuote(path)}`,
        input.signal,
        { acceptedExitCodes: [1] },
      );
      totalBytes += Buffer.byteLength(untrackedDiff, 'utf8');
      if (totalBytes > MAX_GIT_OUTPUT_BYTES) {
        throw new WorkspaceGitServiceError('git_failed', `Git output exceeded the ${MAX_GIT_OUTPUT_BYTES} byte review limit`);
      }
      parts.push(untrackedDiff);
    }
    return { files: parseUnifiedDiff(parts.filter(Boolean).join('\n')) };
  }

  async mutate(input: WorkspaceGitMutationInput): Promise<{
    action: WorkspaceGitMutationAction;
    revision: string;
    head?: string;
  }> {
    if (!input.expectedRevision.trim()) throw invalid('expectedRevision is required');
    const current = await this.status(input.signal);
    if (current.revision !== input.expectedRevision) {
      throw new WorkspaceGitServiceError('revision_conflict', 'Workspace Git state changed; refresh Changes and reauthorize the action', {
        details: { expectedRevision: input.expectedRevision, currentRevision: current.revision },
      });
    }

    const command = mutationCommand(input);
    await this.#run(command, input.signal);
    const next = await this.status(input.signal);
    return { action: input.action, revision: next.revision, ...(next.branch.oid ? { head: next.branch.oid } : {}) };
  }

  async #run(
    command: string,
    signal?: AbortSignal,
    options: { allowEmptyRepository?: boolean; acceptedExitCodes?: number[] } = {},
  ): Promise<string> {
    const result = await this.#runner.run({ command, timeoutMs: 30_000, signal });
    if (!result.success) {
      const diagnostic = normalizeGitOutput(diagnosticText(result));
      if (result.exitCode !== undefined && options.acceptedExitCodes?.includes(result.exitCode)) {
        if (Buffer.byteLength(diagnostic, 'utf8') > MAX_GIT_OUTPUT_BYTES) {
          throw new WorkspaceGitServiceError('git_failed', `Git output exceeded the ${MAX_GIT_OUTPUT_BYTES} byte review limit`);
        }
        return diagnostic;
      }
      if (options.allowEmptyRepository && /does not have any commits yet|ambiguous argument 'HEAD'|unknown revision.*HEAD/i.test(diagnostic)) {
        return '';
      }
      if (/not a git repository/i.test(diagnostic)) {
        throw new WorkspaceGitServiceError('not_git_repository', 'The effective workspace is not a Git repository', {
          details: { recovery: { action: 'initialize-or-select-repository', message: 'Initialize Git or select a repository workspace.' } },
        });
      }
      throw new WorkspaceGitServiceError('git_failed', safeGitDiagnostic(diagnostic));
    }
    const output = normalizeGitOutput(result.output === '(no output)' ? '' : result.output ?? '');
    if (Buffer.byteLength(output, 'utf8') > MAX_GIT_OUTPUT_BYTES) {
      throw new WorkspaceGitServiceError('git_failed', `Git output exceeded the ${MAX_GIT_OUTPUT_BYTES} byte review limit`);
    }
    return output;
  }

  async #contentFingerprint(entries: WorkspaceGitStatusResult['entries'], signal?: AbortSignal): Promise<string> {
    const tracked = await this.#run(
      `if ${GIT} rev-parse --verify HEAD >/dev/null 2>&1; then ${GIT} diff --no-ext-diff --no-color --binary --full-index HEAD; else ${GIT} diff --no-ext-diff --no-color --binary --full-index --cached; fi | ${GIT} hash-object --stdin`,
      signal,
    );
    const untracked = entries
      .filter((entry) => entry.index === '?' || entry.workingTree === '?')
      .map((entry) => validatePath(entry.path));
    const hashes: string[] = [];
    for (let offset = 0; offset < untracked.length; offset += 128) {
      const paths = untracked.slice(offset, offset + 128);
      hashes.push(await this.#run(`${GIT} hash-object --no-filters -- ${paths.map(shellQuote).join(' ')}`, signal));
    }
    return [tracked.trim(), ...hashes.map((value) => value.trim())].join('\n');
  }
}

function mutationCommand(input: WorkspaceGitMutationInput): string {
  if (input.action === 'stage') {
    return `${GIT} add -- ${requiredPaths(input.paths).map(shellQuote).join(' ')}`;
  }
  if (input.action === 'commit') {
    const message = input.message?.trim();
    if (!message) throw invalid('Commit message is required');
    if (Buffer.byteLength(message, 'utf8') > MAX_COMMIT_MESSAGE_BYTES) throw invalid('Commit message is too large');
    return `${GIT} commit -m ${shellQuote(message)}`;
  }
  if (input.action === 'publish') {
    const args = [`${GIT} push`];
    if (input.force) args.push('--force-with-lease');
    if (input.remote) args.push(validateGitRef(input.remote, 'remote'));
    if (input.refspec) args.push(validateGitRef(input.refspec, 'refspec'));
    return args.join(' ');
  }
  if (input.action === 'discard') {
    return `${GIT} restore --worktree --source=HEAD -- ${requiredPaths(input.paths).map(shellQuote).join(' ')}`;
  }
  if (input.action === 'reset') {
    return `${GIT} reset --mixed ${validateGitRef(input.target ?? 'HEAD', 'target')}`;
  }
  throw invalid(`Unsupported Git action: ${String(input.action)}`);
}

function parseStatus(output: string): { branch: WorkspaceGitBranchState; entries: WorkspaceGitStatusResult['entries'] } {
  const branch: WorkspaceGitBranchState = { ahead: 0, behind: 0, detached: false };
  const entries: WorkspaceGitStatusResult['entries'] = [];
  for (const line of output.replace(/\r\n/g, '\n').split('\n')) {
    if (!line) continue;
    if (line.startsWith('# branch.oid ')) {
      const oid = line.slice('# branch.oid '.length).trim();
      if (oid !== '(initial)') branch.oid = oid;
      continue;
    }
    if (line.startsWith('# branch.head ')) {
      const head = line.slice('# branch.head '.length).trim();
      branch.detached = head === '(detached)';
      if (!branch.detached) branch.head = head;
      continue;
    }
    if (line.startsWith('# branch.upstream ')) {
      branch.upstream = line.slice('# branch.upstream '.length).trim();
      continue;
    }
    if (line.startsWith('# branch.ab ')) {
      const match = line.match(/\+(\d+)\s+-(\d+)/);
      if (match) { branch.ahead = Number(match[1]); branch.behind = Number(match[2]); }
      continue;
    }
    if (line.startsWith('? ')) {
      entries.push({ path: line.slice(2), index: '?', workingTree: '?' });
      continue;
    }
    if (line.startsWith('! ')) continue;
    const fields = line.split(' ');
    const recordType = fields[0];
    const state = fields[1] ?? '..';
    if (recordType === '1') {
      entries.push({ path: fields.slice(8).join(' '), index: state[0] ?? '.', workingTree: state[1] ?? '.' });
    } else if (recordType === '2') {
      const paths = fields.slice(9).join(' ').split('\t');
      entries.push({ path: paths[0] ?? '', oldPath: paths[1], index: state[0] ?? '.', workingTree: state[1] ?? '.' });
    } else if (recordType === 'u') {
      entries.push({ path: fields.slice(10).join(' '), index: state[0] ?? 'U', workingTree: state[1] ?? 'U', conflicted: true });
    }
  }
  return { branch, entries: entries.filter((entry) => entry.path.length > 0) };
}

function parseUnifiedDiff(output: string): WorkspaceGitDiffFile[] {
  const files: WorkspaceGitDiffFile[] = [];
  let file: WorkspaceGitDiffFile | undefined;
  let hunk: WorkspaceGitDiffHunk | undefined;
  let oldLine = 0;
  let newLine = 0;
  for (const rawLine of output.replace(/\r\n/g, '\n').split('\n')) {
    if (rawLine.startsWith('diff --git ')) {
      file = { path: '', additions: 0, deletions: 0, binary: false, hunks: [] };
      files.push(file);
      hunk = undefined;
      continue;
    }
    if (!file) continue;
    if (rawLine.startsWith('rename from ')) { file.oldPath = decodeGitPath(rawLine.slice('rename from '.length)); continue; }
    if (rawLine.startsWith('rename to ')) { file.path = decodeGitPath(rawLine.slice('rename to '.length)); continue; }
    if (rawLine.startsWith('--- ')) {
      const oldPath = diffMarkerPath(rawLine.slice(4));
      if (oldPath) file.oldPath = oldPath;
      continue;
    }
    if (rawLine.startsWith('+++ ')) {
      const nextPath = diffMarkerPath(rawLine.slice(4));
      if (nextPath) file.path = nextPath;
      else if (!file.path && file.oldPath) file.path = file.oldPath;
      continue;
    }
    if (rawLine.startsWith('Binary files ') || rawLine.startsWith('GIT binary patch')) {
      file.binary = true;
      continue;
    }
    const header = rawLine.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[3]);
      hunk = {
        header: `@@ -${header[1]}${header[2] ? `,${header[2]}` : ''} +${header[3]}${header[4] ? `,${header[4]}` : ''} @@${header[5] ?? ''}`,
        oldStart: oldLine,
        oldLines: header[2] === undefined ? 1 : Number(header[2]),
        newStart: newLine,
        newLines: header[4] === undefined ? 1 : Number(header[4]),
        lines: [],
      };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk || rawLine.startsWith('\\ No newline at end of file')) continue;
    const prefix = rawLine[0];
    const text = rawLine.slice(1);
    let line: WorkspaceGitDiffLine | undefined;
    if (prefix === ' ') line = { kind: 'context', oldLine: oldLine++, newLine: newLine++, text };
    else if (prefix === '-') { line = { kind: 'remove', oldLine: oldLine++, text }; file.deletions++; }
    else if (prefix === '+') { line = { kind: 'add', newLine: newLine++, text }; file.additions++; }
    if (line) hunk.lines.push(line);
  }
  return files.filter((candidate) => candidate.path.length > 0 || candidate.oldPath).map((candidate) => ({
    ...candidate,
    path: candidate.path || candidate.oldPath!,
  }));
}

function diffMarkerPath(value: string): string | undefined {
  if (value === '/dev/null') return undefined;
  const decoded = decodeGitPath(value);
  return decoded.startsWith('a/') || decoded.startsWith('b/') ? decoded.slice(2) : decoded;
}

function decodeGitPath(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith('"')) return trimmed;
  try { return JSON.parse(trimmed); } catch { return trimmed.slice(1, -1); }
}

function revisionForStatus(output: string, contentFingerprint: string): string {
  return createHash('sha256')
    .update(output.replace(/\r\n/g, '\n'))
    .update('\0')
    .update(contentFingerprint)
    .digest('hex');
}

function requiredPaths(paths: string[] | undefined): string[] {
  if (!paths?.length) throw invalid('At least one path is required');
  return [...new Set(paths.map(validatePath))].sort();
}

function parseNullTerminatedPaths(output: string): string[] {
  const terminator = output.lastIndexOf('\0');
  if (terminator < 0) return [];
  return output.slice(0, terminator).split('\0').filter(Boolean);
}

function validatePath(path: string): string {
  if (!path || path.startsWith('-') || /[\0\r\n]/.test(path)) throw invalid('Git path is invalid');
  return path;
}

function validateGitRef(value: string, field: string): string {
  if (!value || value.startsWith('-') || !/^[A-Za-z0-9._/@{}^~:+-]+$/.test(value)) throw invalid(`${field} is not a safe Git ref`);
  return value;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function positiveInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw invalid(`${field} must be a positive integer`);
  return value;
}

function invalid(message: string): WorkspaceGitServiceError {
  return new WorkspaceGitServiceError('invalid_request', message);
}

function diagnosticText(result: RestrictedCommandResult): string {
  return [result.error, result.output].filter(Boolean).join('\n').trim() || `Git exited with code ${result.exitCode ?? 'unknown'}`;
}

function normalizeGitOutput(value: string): string {
  return value
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => !/^git: error: couldn't create cache file '.*\/xcrun_db-[^']+' \(errno=Operation not permitted\)$/.test(line))
    .join('\n')
    .trim();
}

function safeGitDiagnostic(value: string): string {
  return value.replace(/[\0\r]/g, '').slice(0, 2_000) || 'Git action failed';
}
