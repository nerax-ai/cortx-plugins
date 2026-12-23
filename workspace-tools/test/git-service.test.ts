import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RestrictedCommandRequest, RestrictedCommandResult, RestrictedRunner } from '../src/restricted-runner/index.js';
import { createRestrictedRunner } from '../src/restricted-runner/index.js';
import { WorkspaceGitService } from '../src/services/git.js';

describe('WorkspaceGitService', () => {
  test('normalizes status and unified hunks without exposing raw Git execution', async () => {
    const runner = new ScriptedRunner((request) => {
      if (request.command.includes('status --porcelain=v2')) {
        return success('# branch.oid abc123\n# branch.head feature/u8\n# branch.upstream origin/feature/u8\n# branch.ab +2 -1\n1 .M N... 100644 100644 100644 abc123 abc123 src/a.ts\n');
      }
      if (request.command.includes('hash-object --stdin')) return success('fingerprint-a\n');
      if (request.command.includes('ls-files --others')) return success('');
      if (request.command.includes('diff --no-ext-diff')) {
        return success([
          'diff --git a/src/a.ts b/src/a.ts',
          'index 789..abc 100644',
          '--- a/src/a.ts',
          '+++ b/src/a.ts',
          '@@ -1,2 +1,2 @@',
          '-const value = 1;',
          '+const value = 2;',
          ' export { value };',
          '',
        ].join('\n'));
      }
      throw new Error(`Unexpected command: ${request.command}`);
    });
    const service = new WorkspaceGitService(runner);

    const status = await service.status();
    const diff = await service.diff({});

    expect(status).toMatchObject({
      revision: expect.any(String),
      branch: { head: 'feature/u8', upstream: 'origin/feature/u8', ahead: 2, behind: 1 },
      entries: [{ path: 'src/a.ts', index: '.', workingTree: 'M' }],
    });
    expect(diff.files[0]).toMatchObject({
      path: 'src/a.ts',
      additions: 1,
      deletions: 1,
      hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2 }],
    });
    expect(diff.files[0]!.hunks[0]!.lines.map((line) => line.kind)).toEqual(['remove', 'add', 'context']);
  });

  test('rejects a stale approved mutation before invoking the Git action', async () => {
    let statusCall = 0;
    const runner = new ScriptedRunner((request) => {
      if (request.command.includes('status --porcelain=v2')) {
        statusCall++;
        return success(statusCall === 1
          ? '# branch.oid abc123\n# branch.head main\n1 .M N... 100644 100644 100644 abc abc file.txt\n'
          : '# branch.oid abc123\n# branch.head main\n1 .M N... 100644 100644 100644 abc abc changed.txt\n');
      }
      if (request.command.includes('hash-object --stdin')) return success('fingerprint-a\n');
      if (request.command.includes(' add ')) throw new Error('stale mutation reached git add');
      throw new Error(`Unexpected command: ${request.command}`);
    });
    const service = new WorkspaceGitService(runner);
    const approved = await service.status();

    await expect(service.mutate({ action: 'stage', paths: ['file.txt'], expectedRevision: approved.revision }))
      .rejects.toMatchObject({ code: 'revision_conflict', retryable: true });
    expect(runner.commands.some((command) => command.includes(' add '))).toBe(false);
  });

  test('changes the revision when tracked content changes without changing porcelain status', async () => {
    let fingerprintCall = 0;
    const runner = new ScriptedRunner((request) => {
      if (request.command.includes('status --porcelain=v2')) {
        return success('# branch.oid abc123\n# branch.head main\n1 .M N... 100644 100644 100644 abc abc file.txt\n');
      }
      if (request.command.includes('hash-object --stdin')) {
        fingerprintCall++;
        return success(fingerprintCall === 1 ? 'content-a\n' : 'content-b\n');
      }
      throw new Error(`Unexpected command: ${request.command}`);
    });
    const service = new WorkspaceGitService(runner);

    const before = await service.status();
    const after = await service.status();

    expect(after.revision).not.toBe(before.revision);
  });

  test('includes untracked files as reviewable unified diffs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cortx-git-untracked-'));
    try {
      git(root, ['init']);
      git(root, ['config', 'user.name', 'Cortx Test']);
      git(root, ['config', 'user.email', 'cortx@example.invalid']);
      writeFileSync(join(root, 'tracked.txt'), 'tracked\n');
      git(root, ['add', 'tracked.txt']);
      git(root, ['commit', '-m', 'initial']);
      writeFileSync(join(root, 'new file.txt'), 'first\nsecond\n');
      const runner = await createRestrictedRunner({
        root,
        deniedPaths: [join(root, '.cortx')],
        network: { mode: 'deny' },
        environment: { allow: ['PATH', 'LANG', 'LC_ALL', 'TMPDIR'] },
      });
      try {
        if (!runner.support.available) return;
        const files = (await new WorkspaceGitService(runner).diff({})).files;
        expect(files).toContainEqual(expect.objectContaining({
          path: 'new file.txt',
          additions: 2,
          deletions: 0,
          binary: false,
        }));
      } finally {
        await runner.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  test('uses the restricted worker in a real repository and rejects same-path stale content', async () => {
    if (process.platform !== 'darwin') return;
    const root = mkdtempSync(join(tmpdir(), 'cortx-git-service-'));
    try {
      git(root, ['init']);
      git(root, ['config', 'user.name', 'Cortx Test']);
      git(root, ['config', 'user.email', 'cortx@example.invalid']);
      writeFileSync(join(root, 'file.txt'), 'one\n');
      git(root, ['add', 'file.txt']);
      git(root, ['commit', '-m', 'initial']);
      const runner = await createRestrictedRunner({
        root,
        deniedPaths: [join(root, '.cortx')],
        network: { mode: 'deny' },
        environment: { allow: ['PATH', 'LANG', 'LC_ALL', 'TMPDIR'] },
      });
      try {
        if (!runner.support.available) return;
        const service = new WorkspaceGitService(runner);
        writeFileSync(join(root, 'file.txt'), 'two\n');
        const approved = await service.status();
        expect((await service.status()).revision).toBe(approved.revision);
        expect((await service.diff({})).files[0]).toMatchObject({ path: 'file.txt', additions: 1, deletions: 1 });

        writeFileSync(join(root, 'file.txt'), 'three\n');
        await expect(service.mutate({ action: 'stage', paths: ['file.txt'], expectedRevision: approved.revision }))
          .rejects.toMatchObject({ code: 'revision_conflict' });
        expect(git(root, ['diff', '--cached', '--name-only'])).toBe('');
      } finally {
        await runner.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

});

class ScriptedRunner implements RestrictedRunner {
  readonly support = { platform: 'darwin' as const, architecture: 'test', isolation: 'seatbelt' as const, available: true };
  readonly commands: string[] = [];
  readonly #execute: (request: RestrictedCommandRequest) => RestrictedCommandResult;

  constructor(execute: (request: RestrictedCommandRequest) => RestrictedCommandResult) {
    this.#execute = execute;
  }

  async run(request: RestrictedCommandRequest): Promise<RestrictedCommandResult> {
    this.commands.push(request.command);
    return this.#execute(request);
  }

  close() {}
}

function success(output: string): RestrictedCommandResult {
  return { success: true, output, exitCode: 0 };
}

function git(root: string, args: string[]): string {
  return execFileSync('/usr/bin/git', args, { cwd: root, encoding: 'utf8' }).trim();
}
