import { lstat, readdir, realpath } from 'fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'path';
import { throwIfToolAborted } from './signals.js';

function isOutsideRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

export function globToRegExp(glob: string): RegExp {
  let source = '^';
  for (const char of glob) {
    if (char === '*') {
      source += '[^/]*';
    } else if (char === '?') {
      source += '[^/]';
    } else {
      source += char.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&');
    }
  }
  source += '$';
  return new RegExp(source);
}

export async function collectWorkspaceFiles(
  workingDirectory: string,
  start: string,
  hostSignal?: AbortSignal,
  toolSignal?: AbortSignal,
): Promise<string[]> {
  throwIfToolAborted(hostSignal, toolSignal);
  const root = resolve(workingDirectory);
  const realRoot = await realpath(root);
  const files: string[] = [];

  async function walk(target: string): Promise<void> {
    throwIfToolAborted(hostSignal, toolSignal);
    const stat = await lstat(target);
    if (stat.isSymbolicLink()) {
      const realTarget = await realpath(target);
      if (isOutsideRoot(realRoot, realTarget)) return;
      return;
    }
    if (stat.isDirectory()) {
      const entries = await readdir(target);
      for (const entry of entries) {
        throwIfToolAborted(hostSignal, toolSignal);
        await walk(join(target, entry));
      }
      return;
    }
    if (stat.isFile()) files.push(target);
  }

  await walk(start);
  return files;
}

export function workspaceDisplayPath(cwd: string, target: string): string {
  const rel = relative(resolve(cwd), target);
  return rel || basename(target);
}
