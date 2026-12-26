import type { Tool } from '@cortx-ai/sdk';
import { isWorkspacePathError } from './path-safety.js';
import { abortedToolResult, isToolAborted } from './signals.js';
import { WorkspaceFileService } from './services/files.js';
import { workspaceServicePolicy, type WorkspaceServicePolicy } from './services/policy.js';

const DIFF_CONTEXT_LINES = 3;

export interface FileDiffLine {
  kind: 'context' | 'remove' | 'add';
  oldLine?: number;
  newLine?: number;
  text: string;
}

export interface FileEditDetails {
  kind: 'file_edit';
  path: string;
  contextLines: number;
  oldStartLine: number;
  newStartLine: number;
  removedLines: number;
  addedLines: number;
  lines: FileDiffLine[];
}

function splitLines(text: string): string[] {
  return text.replace(/\r\n/g, '\n').split('\n');
}

function displayLines(text: string): string[] {
  const lines = splitLines(text);
  return lines.length > 1 && lines[lines.length - 1] === '' ? lines.slice(0, -1) : lines;
}

function lineNumberForIndex(index: number): number {
  return index + 1;
}

function commonPrefixLength(left: string[], right: string[]): number {
  const max = Math.min(left.length, right.length);
  let index = 0;
  while (index < max && left[index] === right[index]) index++;
  return index;
}

function commonSuffixLength(left: string[], right: string[], prefixLength: number): number {
  const max = Math.min(left.length, right.length) - prefixLength;
  let count = 0;
  while (count < max && left[left.length - 1 - count] === right[right.length - 1 - count]) count++;
  return count;
}

export function buildFileEditDetails(path: string, content: string, updated: string): FileEditDetails {
  const oldLines = displayLines(content);
  const newLines = displayLines(updated);
  const prefixLength = commonPrefixLength(oldLines, newLines);
  const suffixLength = commonSuffixLength(oldLines, newLines, prefixLength);
  const oldChangeStart = prefixLength;
  const newChangeStart = prefixLength;
  const oldChangeEnd = oldLines.length - suffixLength;
  const newChangeEnd = newLines.length - suffixLength;
  const beforeContextStart = Math.max(0, oldChangeStart - DIFF_CONTEXT_LINES);
  const afterContextCount = Math.min(
    DIFF_CONTEXT_LINES,
    oldLines.length - oldChangeEnd,
    newLines.length - newChangeEnd,
  );
  const lines: FileDiffLine[] = [];

  for (let index = beforeContextStart; index < oldChangeStart; index++) {
    lines.push({
      kind: 'context',
      oldLine: lineNumberForIndex(index),
      newLine: lineNumberForIndex(index),
      text: oldLines[index] ?? '',
    });
  }
  for (let index = oldChangeStart; index < oldChangeEnd; index++) {
    lines.push({
      kind: 'remove',
      oldLine: lineNumberForIndex(index),
      text: oldLines[index] ?? '',
    });
  }
  for (let index = newChangeStart; index < newChangeEnd; index++) {
    lines.push({
      kind: 'add',
      newLine: lineNumberForIndex(index),
      text: newLines[index] ?? '',
    });
  }
  for (let index = 0; index < afterContextCount; index++) {
    const oldIndex = oldChangeEnd + index;
    const newIndex = newChangeEnd + index;
    lines.push({
      kind: 'context',
      oldLine: lineNumberForIndex(oldIndex),
      newLine: lineNumberForIndex(newIndex),
      text: oldLines[oldIndex] ?? newLines[newIndex] ?? '',
    });
  }

  return {
    kind: 'file_edit',
    path,
    contextLines: DIFF_CONTEXT_LINES,
    oldStartLine: lineNumberForIndex(oldChangeStart),
    newStartLine: lineNumberForIndex(newChangeStart),
    removedLines: Math.max(0, oldChangeEnd - oldChangeStart),
    addedLines: Math.max(0, newChangeEnd - newChangeStart),
    lines,
  };
}

export function createEditTool(workingDirectory: string, hostSignal?: AbortSignal, policyInput: Partial<WorkspaceServicePolicy> = {}): Tool {
  const files = new WorkspaceFileService(workingDirectory, workspaceServicePolicy(workingDirectory, policyInput));
  return {
    name: 'edit',
    description: 'Replace exact text in a file. oldText must match exactly.',
    sideEffects: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path (relative or absolute)' },
        oldText: { type: 'string', description: 'Exact text to find and replace' },
        newText: { type: 'string', description: 'Replacement text' },
      },
      required: ['path', 'oldText', 'newText'],
    },
    execute: async ({ path, oldText, newText }, context) => {
      if (isToolAborted(hostSignal, context.signal)) return abortedToolResult();
      if (typeof path !== 'string' || typeof oldText !== 'string' || typeof newText !== 'string')
        return { success: false, error: 'path, oldText, and newText must be strings' };
      try {
        const { before: content, after: updated } = await files.replaceText(
          path,
          oldText,
          newText,
          hostSignal && context.signal ? AbortSignal.any([hostSignal, context.signal]) : hostSignal ?? context.signal,
        );
        const details = buildFileEditDetails(path, content, updated);
        return { success: true, output: `Edited ${path}`, details };
      } catch (error) {
        if (isWorkspacePathError(error)) return { success: false, error: error.message };
        if (error instanceof Error && (error.message.startsWith('Text not found') || error.message.startsWith('Text is not unique'))) {
          return { success: false, error: error.message };
        }
        throw error;
      }
    },
  };
}
