import { text as sampleText } from './locales/zh-CN';
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { chmodSync, constants, mkdtempSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync, existsSync, readFileSync, realpathSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ToolContext } from '@cortx-ai/sdk';
import { createReadTool } from '../src/read';
import { createWriteTool } from '../src/write';
import { createEditTool } from '../src/edit';
import { checkShellAvailable, createBashTool } from '../src/bash';
import { createGrepTool } from '../src/grep';
import { createFindTool } from '../src/find';
import { createLsTool } from '../src/ls';
import { openWorkspaceFileNoFollow, resolveWritableWorkspacePath, resolveWorkspacePath } from '../src/path-safety';
import { WorkspaceFileService } from '../src/services/files';
import { workspaceServicePolicy } from '../src/services/policy';

let tmpDir: string;
let outsideDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'cortx-code-test-'));
  outsideDir = mkdtempSync(join(tmpdir(), 'cortx-code-outside-'));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
  rmSync(outsideDir, { recursive: true, force: true });
});

function toolContext(): ToolContext {
  return {
    sessionId: '1',
    toolCallId: 'tc1',
    workingDirectory: tmpDir,
    logger: {} as ToolContext['logger'],
  };
}

describe('createReadTool', () => {
  test('reads file content', async () => {
    const tool = createReadTool(tmpDir);
    writeFileSync(join(tmpDir, 'test.txt'), 'hello world');
    const result = await tool.execute({ path: 'test.txt' }, toolContext());
    expect(result.success).toBe(true);
    expect(result.output).toBe('hello world');
  });

  test('throws for missing file', async () => {
    const tool = createReadTool(tmpDir);
    try {
      await tool.execute({ path: 'missing.txt' }, toolContext());
      expect(true).toBe(false); // Should not reach here
    } catch (e) {
      expect((e as any).code).toBe('ENOENT');
    }
  });

  test('respects offset and limit', async () => {
    const tool = createReadTool(tmpDir);
    writeFileSync(join(tmpDir, 'lines.txt'), 'line1\nline2\nline3\nline4\nline5');
    const result = await tool.execute({ path: 'lines.txt', offset: 2, limit: 2 }, toolContext());
    expect(result.success).toBe(true);
    expect(result.output).toContain('line2');
    expect(result.output).toContain('line3');
    expect(result.output).not.toContain('line1');
    expect(result.output).not.toContain('line5');
  });

  test('handles absolute path', async () => {
    const tool = createReadTool(tmpDir);
    writeFileSync(join(tmpDir, 'abs.txt'), 'absolute');
    const result = await tool.execute({ path: join(tmpDir, 'abs.txt') }, toolContext());
    expect(result.success).toBe(true);
    expect(result.output).toBe('absolute');
  });

  test('rejects paths outside the workspace', async () => {
    const tool = createReadTool(tmpDir);
    writeFileSync(join(outsideDir, 'secret.txt'), 'secret');
    const result = await tool.execute({ path: join(outsideDir, 'secret.txt') }, toolContext());
    expect(result.success).toBe(false);
    expect(result.error).toContain('workspace');
  });

  test('rejects symlinks that escape the workspace', async () => {
    const tool = createReadTool(tmpDir);
    writeFileSync(join(outsideDir, 'secret.txt'), 'secret');
    symlinkSync(join(outsideDir, 'secret.txt'), join(tmpDir, 'secret-link.txt'));
    const result = await tool.execute({ path: 'secret-link.txt' }, toolContext());
    expect(result.success).toBe(false);
    expect(result.error).toContain('workspace');
  });
});

describe('workspace path safety', () => {
  test('canonicalizes existing symlinked paths to their real target', async () => {
    mkdirSync(join(tmpDir, 'real'));
    writeFileSync(join(tmpDir, 'real', 'safe.txt'), 'safe');
    symlinkSync(join(tmpDir, 'real', 'safe.txt'), join(tmpDir, 'safe-link.txt'));

    await expect(resolveWorkspacePath(tmpDir, 'safe-link.txt')).resolves.toBe(
      realpathSync(join(tmpDir, 'real', 'safe.txt')),
    );
  });

  test('canonicalizes writable symlinked parent directories before file operations', async () => {
    mkdirSync(join(tmpDir, 'real-parent'));
    symlinkSync(join(tmpDir, 'real-parent'), join(tmpDir, 'parent-link'));

    await expect(resolveWritableWorkspacePath(tmpDir, 'parent-link/new.txt')).resolves.toBe(
      join(realpathSync(join(tmpDir, 'real-parent')), 'new.txt'),
    );
  });

  test('anchors the opened parent directory during a concurrent ancestor symlink swap', async () => {
    const slot = join(tmpDir, 'slot');
    const parked = join(tmpDir, 'slot-parked');
    mkdirSync(slot);
    writeFileSync(join(slot, 'value.txt'), 'workspace-value');
    writeFileSync(join(outsideDir, 'value.txt'), 'outside-secret');
    const files = new WorkspaceFileService(tmpDir, workspaceServicePolicy(tmpDir));
    let stop = false;
    const swapper = (async () => {
      while (!stop) {
        renameSync(slot, parked);
        symlinkSync(outsideDir, slot);
        await Bun.sleep(0);
        rmSync(slot);
        renameSync(parked, slot);
        await Bun.sleep(0);
      }
    })();
    const observed: string[] = [];
    try {
      for (let index = 0; index < 200; index++) {
        try {
          observed.push(await files.readText('slot/value.txt'));
        } catch {
          // A racing rename may fail closed with ENOENT or a workspace policy error.
        }
      }
    } finally {
      stop = true;
      await swapper;
    }

    expect(observed.length).toBeGreaterThan(0);
    expect(observed).not.toContain('outside-secret');
    expect(observed.every((value) => value === 'workspace-value')).toBe(true);
  });

  test('accepts canonical denied paths when the workspace root uses a filesystem alias', async () => {
    mkdirSync(join(tmpDir, '.cortx'));
    writeFileSync(join(tmpDir, 'visible.txt'), 'visible');
    writeFileSync(join(tmpDir, '.cortx', 'state.json'), 'product-state');
    const files = new WorkspaceFileService(tmpDir, {
      ...workspaceServicePolicy(tmpDir),
      deniedPaths: [join(realpathSync(tmpDir), '.cortx')],
    });

    await expect(files.readText('visible.txt')).resolves.toBe('visible');
    await expect(files.readText('.cortx/state.json')).rejects.toMatchObject({
      code: 'workspace_path_denied',
    });
  });

  test('materializes a writable anchored handle when descriptor duplication is restricted', async () => {
    const handle = await openWorkspaceFileNoFollow(
      tmpDir,
      'anchored-write.txt',
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC,
      workspaceServicePolicy(tmpDir),
    );
    try {
      await handle.writeFile('anchored');
    } finally {
      await handle.close();
    }

    expect(readFileSync(join(tmpDir, 'anchored-write.txt'), 'utf-8')).toBe('anchored');
  });
});

describe('createWriteTool', () => {
  test('writes file content', async () => {
    const tool = createWriteTool(tmpDir);
    const result = await tool.execute({ path: 'new.txt', content: 'written' }, toolContext());
    expect(result.success).toBe(true);
    expect(readFileSync(join(tmpDir, 'new.txt'), 'utf-8')).toBe('written');
  });

  test('creates nested directories', async () => {
    const tool = createWriteTool(tmpDir);
    const result = await tool.execute({ path: 'a/b/c/file.txt', content: 'nested' }, toolContext());
    expect(result.success).toBe(true);
    expect(existsSync(join(tmpDir, 'a/b/c/file.txt'))).toBe(true);
  });

  test('overwrites existing file', async () => {
    const tool = createWriteTool(tmpDir);
    await tool.execute({ path: 'overwrite.txt', content: 'original' }, toolContext());
    await tool.execute({ path: 'overwrite.txt', content: 'replaced' }, toolContext());
    expect(readFileSync(join(tmpDir, 'overwrite.txt'), 'utf-8')).toBe('replaced');
  });

  test('preserves the mode of an existing file while overwriting its contents', async () => {
    const target = join(tmpDir, 'executable.sh');
    writeFileSync(target, '#!/bin/sh\necho original\n');
    chmodSync(target, 0o755);
    const tool = createWriteTool(tmpDir);

    const result = await tool.execute({ path: 'executable.sh', content: '#!/bin/sh\necho replaced\n' }, toolContext());

    expect(result.success).toBe(true);
    expect(statSync(target).mode & 0o777).toBe(0o755);
  });

  test('rejects writes outside the workspace', async () => {
    const tool = createWriteTool(tmpDir);
    const target = join(outsideDir, 'owned.txt');
    const result = await tool.execute({ path: target, content: 'owned' }, toolContext());
    expect(result.success).toBe(false);
    expect(result.error).toContain('workspace');
    expect(existsSync(target)).toBe(false);
  });

  test('rejects writes through symlinked parent directories', async () => {
    const tool = createWriteTool(tmpDir);
    symlinkSync(outsideDir, join(tmpDir, 'outside-link'));
    const result = await tool.execute({ path: 'outside-link/owned.txt', content: 'owned' }, toolContext());
    expect(result.success).toBe(false);
    expect(result.error).toContain('workspace');
    expect(existsSync(join(outsideDir, 'owned.txt'))).toBe(false);
  });
});

describe('createEditTool', () => {
  test('replaces text in file', async () => {
    const tool = createEditTool(tmpDir);
    writeFileSync(join(tmpDir, 'edit.txt'), 'hello world');
    const result = await tool.execute({ path: 'edit.txt', oldText: 'world', newText: 'universe' }, toolContext());
    expect(result.success).toBe(true);
    expect(readFileSync(join(tmpDir, 'edit.txt'), 'utf-8')).toBe('hello universe');
  });

  test('returns contextual edit details for UI diff rendering', async () => {
    const tool = createEditTool(tmpDir);
    writeFileSync(join(tmpDir, 'context.txt'), ['before-1', 'before-2', 'Hello, World!', 'same line', 'after-1', 'after-2'].join('\n'));
    const result = await tool.execute(
      { path: 'context.txt', oldText: 'Hello, World!\nsame line', newText: 'Hello, World!\nsame line\nadded line' },
      toolContext(),
    );
    const details = result.details as any;

    expect(result.success).toBe(true);
    expect(details).toMatchObject({
      kind: 'file_edit',
      path: 'context.txt',
      contextLines: 3,
      removedLines: 0,
      addedLines: 1,
    });
    expect(details.lines.map((line: any) => `${line.kind}:${line.text}`)).toEqual([
      'context:before-2',
      'context:Hello, World!',
      'context:same line',
      'add:added line',
      'context:after-1',
      'context:after-2',
    ]);
  });

  test('reports real file line numbers when editing a middle line', async () => {
    const tool = createEditTool(tmpDir);
    writeFileSync(join(tmpDir, 'middle.txt'), ['one', 'two', 'status: draft', 'four', 'five'].join('\n'));
    const result = await tool.execute(
      { path: 'middle.txt', oldText: 'status: draft', newText: 'status: ready' },
      toolContext(),
    );
    const details = result.details as any;

    expect(result.success).toBe(true);
    expect(details).toMatchObject({
      oldStartLine: 3,
      newStartLine: 3,
      removedLines: 1,
      addedLines: 1,
    });
    expect(details.lines.map((line: any) => [line.kind, line.oldLine, line.newLine, line.text])).toEqual([
      ['context', 1, 1, 'one'],
      ['context', 2, 2, 'two'],
      ['remove', 3, undefined, 'status: draft'],
      ['add', undefined, 3, 'status: ready'],
      ['context', 4, 4, 'four'],
      ['context', 5, 5, 'five'],
    ]);
  });

  test('returns nearby file context when appending after a one-line oldText match', async () => {
    const tool = createEditTool(tmpDir);
    writeFileSync(join(tmpDir, 'append.txt'), ['one', 'two', 'three', 'four', 'five', 'six'].join('\n'));
    const result = await tool.execute(
      { path: 'append.txt', oldText: 'six', newText: 'six\nseven' },
      toolContext(),
    );
    const details = result.details as any;

    expect(result.success).toBe(true);
    expect(details).toMatchObject({
      kind: 'file_edit',
      path: 'append.txt',
      contextLines: 3,
      removedLines: 0,
      addedLines: 1,
    });
    expect(details.lines.map((line: any) => `${line.kind}:${line.text}`)).toEqual([
      'context:four',
      'context:five',
      'context:six',
      'add:seven',
    ]);
  });

  test('keeps edit details bounded when oldText contains the whole file', async () => {
    const tool = createEditTool(tmpDir);
    const content = ['one', 'two', 'three', 'four', 'five', 'six'].join('\n');
    writeFileSync(join(tmpDir, 'whole-file.txt'), content);
    const result = await tool.execute(
      { path: 'whole-file.txt', oldText: content, newText: `${content}\nseven` },
      toolContext(),
    );
    const details = result.details as any;

    expect(result.success).toBe(true);
    expect(details.lines.map((line: any) => `${line.kind}:${line.text}`)).toEqual([
      'context:four',
      'context:five',
      'context:six',
      'add:seven',
    ]);
  });

  test('returns error if text not found', async () => {
    const tool = createEditTool(tmpDir);
    writeFileSync(join(tmpDir, 'edit2.txt'), 'hello world');
    const result = await tool.execute({ path: 'edit2.txt', oldText: 'missing', newText: 'replaced' }, toolContext());
    expect(result.success).toBe(false);
    expect(result.error).toContain('not found');
  });

  test('throws for missing file', async () => {
    const tool = createEditTool(tmpDir);
    try {
      await tool.execute({ path: 'missing.txt', oldText: 'x', newText: 'y' }, toolContext());
      expect(true).toBe(false); // Should not reach here
    } catch (e) {
      expect((e as any).code).toBe('ENOENT');
    }
  });

  test('rejects ambiguous text matches', async () => {
    const tool = createEditTool(tmpDir);
    writeFileSync(join(tmpDir, 'multi.txt'), 'foo foo foo');
    const result = await tool.execute({ path: 'multi.txt', oldText: 'foo', newText: 'bar' }, toolContext());
    expect(result.success).toBe(false);
    expect(result.error).toContain('not unique');
    expect(readFileSync(join(tmpDir, 'multi.txt'), 'utf-8')).toBe('foo foo foo');
  });

  test('rejects edits outside the workspace', async () => {
    const tool = createEditTool(tmpDir);
    const target = join(outsideDir, 'secret.txt');
    writeFileSync(target, 'secret');
    const result = await tool.execute({ path: target, oldText: 'secret', newText: 'changed' }, toolContext());
    expect(result.success).toBe(false);
    expect(result.error).toContain('workspace');
    expect(readFileSync(target, 'utf-8')).toBe('secret');
  });
});

describe('createBashTool', () => {
  test('executes simple command', async () => {
    if (!await checkShellAvailable()) return;
    const tool = createBashTool(tmpDir);
    const result = await tool.execute({ command: 'echo hello' }, toolContext());
    expect(result.success).toBe(true);
    expect(result.output).toContain('hello');
  });

  test('returns error for failed command', async () => {
    if (!await checkShellAvailable()) return;
    const tool = createBashTool(tmpDir);
    const result = await tool.execute({ command: 'exit 1' }, toolContext());
    expect(result.success).toBe(false);
  });

  test('respects working directory', async () => {
    if (!await checkShellAvailable()) return;
    const tool = createBashTool(tmpDir);
    writeFileSync(join(tmpDir, 'marker.txt'), 'exists');
    const result = await tool.execute({ command: 'ls marker.txt' }, toolContext());
    expect(result.success).toBe(true);
    expect(result.output).toContain('marker.txt');
  });

  test('validates required command parameter', async () => {
    const tool = createBashTool(tmpDir);
    const result = await tool.execute({ command: '' }, toolContext());
    expect(result.success).toBe(false);
    expect(result.error).toContain('required');
  });

  test('rejects unbounded root filesystem scans', async () => {
    const tool = createBashTool(tmpDir);
    const result = await tool.execute({ command: 'find / -name "resolve-base.sh" -path "*references*"' }, toolContext());
    expect(result.success).toBe(false);
    expect(result.error).toContain('unbounded filesystem scan');
  });

  test('allows workspace-scoped find commands', async () => {
    if (!await checkShellAvailable()) return;
    const tool = createBashTool(tmpDir);
    writeFileSync(join(tmpDir, 'resolve-base.sh'), 'ok');
    const result = await tool.execute({ command: 'find . -name "resolve-base.sh"' }, toolContext());
    expect(result.success).toBe(true);
    expect(result.output).toContain('resolve-base.sh');
  });

  test('handles timeout', async () => {
    if (!await checkShellAvailable()) return;
    const tool = createBashTool(tmpDir);
    const result = await tool.execute({ command: 'sleep 5', timeout: 1 }, toolContext());
    expect(result.success).toBe(false);
    expect(result.error).toContain('timed out');
  });
});

describe('createGrepTool', () => {
  test('finds matching pattern in file', async () => {
    const tool = createGrepTool(tmpDir);
    writeFileSync(join(tmpDir, 'test.txt'), 'hello world\nfoo bar\nhello again');
    const result = await tool.execute({ pattern: 'hello' }, toolContext());
    expect(result.success).toBe(true);
    expect(result.output).toContain('hello');
  });

  test('returns no matches for missing pattern', async () => {
    const tool = createGrepTool(tmpDir);
    writeFileSync(join(tmpDir, 'test.txt'), 'hello world');
    const result = await tool.execute({ pattern: 'nonexistent' }, toolContext());
    expect(result.success).toBe(true);
    expect(result.output).toContain('no matches');
  });

  test('respects glob filter', async () => {
    const tool = createGrepTool(tmpDir);
    writeFileSync(join(tmpDir, 'test.txt'), 'pattern');
    writeFileSync(join(tmpDir, 'test.log'), 'pattern');
    const result = await tool.execute({ pattern: 'pattern', glob: '*.txt' }, toolContext());
    expect(result.success).toBe(true);
    expect(result.output).toContain('test.txt');
    expect(result.output).not.toContain('test.log');
  });

  test('searches in subdirectory', async () => {
    const tool = createGrepTool(tmpDir);
    const subDir = join(tmpDir, 'sub');
    require('fs').mkdirSync(subDir);
    writeFileSync(join(subDir, 'nested.txt'), 'found me');
    const result = await tool.execute({ pattern: 'found', path: 'sub' }, toolContext());
    expect(result.success).toBe(true);
    expect(result.output).toContain('found me');
  });

  test('rejects searches outside the workspace', async () => {
    const tool = createGrepTool(tmpDir);
    writeFileSync(join(outsideDir, 'secret.txt'), 'secret');
    const result = await tool.execute({ pattern: 'secret', path: outsideDir }, toolContext());
    expect(result.success).toBe(false);
    expect(result.error).toContain('workspace');
  });
});

describe('createFindTool', () => {
  test('finds files by pattern', async () => {
    const tool = createFindTool(tmpDir);
    writeFileSync(join(tmpDir, 'file.txt'), 'content');
    writeFileSync(join(tmpDir, 'file.md'), 'content');
    const result = await tool.execute({ pattern: '*.txt' }, toolContext());
    expect(result.success).toBe(true);
    expect(result.output).toContain('file.txt');
    expect(result.output).not.toContain('file.md');
  });

  test('finds files in subdirectory', async () => {
    const tool = createFindTool(tmpDir);
    const subDir = join(tmpDir, 'sub');
    require('fs').mkdirSync(subDir);
    writeFileSync(join(subDir, 'nested.txt'), 'content');
    const result = await tool.execute({ pattern: '*.txt' }, toolContext());
    expect(result.success).toBe(true);
    expect(result.output).toContain('nested.txt');
  });

  test('returns no files for missing pattern', async () => {
    const tool = createFindTool(tmpDir);
    writeFileSync(join(tmpDir, 'file.txt'), 'content');
    const result = await tool.execute({ pattern: '*.nonexistent' }, toolContext());
    expect(result.success).toBe(true);
    expect(result.output).toContain('no files found');
  });

  test('searches in specified path', async () => {
    const tool = createFindTool(tmpDir);
    const subDir = join(tmpDir, 'search');
    require('fs').mkdirSync(subDir);
    writeFileSync(join(subDir, 'target.ts'), 'content');
    const result = await tool.execute({ pattern: '*.ts', path: 'search' }, toolContext());
    expect(result.success).toBe(true);
    expect(result.output).toContain('target.ts');
  });

  test('rejects find paths outside the workspace', async () => {
    const tool = createFindTool(tmpDir);
    writeFileSync(join(outsideDir, 'secret.txt'), 'secret');
    const result = await tool.execute({ pattern: '*.txt', path: outsideDir }, toolContext());
    expect(result.success).toBe(false);
    expect(result.error).toContain('workspace');
  });
});

describe('createLsTool', () => {
  test('lists directory contents', async () => {
    const tool = createLsTool(tmpDir);
    writeFileSync(join(tmpDir, 'file1.txt'), 'a');
    writeFileSync(join(tmpDir, 'file2.txt'), 'b');
    const result = await tool.execute({}, toolContext());
    expect(result.success).toBe(true);
    expect(result.output).toContain('file1.txt');
    expect(result.output).toContain('file2.txt');
  });

  test('marks directories with trailing slash', async () => {
    const tool = createLsTool(tmpDir);
    require('fs').mkdirSync(join(tmpDir, 'subdir'));
    writeFileSync(join(tmpDir, 'file.txt'), 'content');
    const result = await tool.execute({}, toolContext());
    expect(result.success).toBe(true);
    expect(result.output).toContain('subdir/');
    expect(result.output).toContain('file.txt');
    expect(result.output).not.toContain('file.txt/');
  });

  test('lists subdirectory contents', async () => {
    const tool = createLsTool(tmpDir);
    const subDir = join(tmpDir, 'sub');
    require('fs').mkdirSync(subDir);
    writeFileSync(join(subDir, 'nested.txt'), 'content');
    const result = await tool.execute({ path: 'sub' }, toolContext());
    expect(result.success).toBe(true);
    expect(result.output).toContain('nested.txt');
  });

  test('returns empty for empty directory', async () => {
    const tool = createLsTool(tmpDir);
    const result = await tool.execute({}, toolContext());
    expect(result.success).toBe(true);
    expect(result.output).toContain('empty');
  });

  test('throws for non-existent directory', async () => {
    const tool = createLsTool(tmpDir);
    try {
      await tool.execute({ path: 'nonexistent' }, toolContext());
      expect(true).toBe(false);
    } catch (e) {
      expect((e as any).code).toBe('ENOENT');
    }
  });

  test('rejects listing outside the workspace', async () => {
    const tool = createLsTool(tmpDir);
    const result = await tool.execute({ path: outsideDir }, toolContext());
    expect(result.success).toBe(false);
    expect(result.error).toContain('workspace');
  });
});

test('edit preserves replacement metacharacters, line breaks and Unicode in the file and diff', async () => {
  const path = 'literal.txt';
  const newText = "$& $$ $` $' $1\n" + sampleText;
  writeFileSync(join(tmpDir, path), 'A target B');
  const result = await createEditTool(tmpDir).execute({ path, oldText: 'target', newText }, toolContext());
  expect(result.success).toBe(true);
  expect(readFileSync(join(tmpDir, path), 'utf8')).toBe(`A ${newText} B`);
  expect(result.details).toMatchObject({ addedLines: 2, removedLines: 1 });
});
