import type { Tool } from '@cortx-ai/sdk';
import { isWorkspacePathError } from './path-safety.js';
import { abortedToolResult, isToolAbortError, isToolAborted } from './signals.js';
import { WorkspaceFileService } from './services/files.js';
import { workspaceServicePolicy, type WorkspaceServicePolicy } from './services/policy.js';

export function createGrepTool(workingDirectory: string, hostSignal?: AbortSignal, policyInput: Partial<WorkspaceServicePolicy> = {}): Tool {
  const files = new WorkspaceFileService(workingDirectory, workspaceServicePolicy(workingDirectory, policyInput));
  return {
    name: 'grep',
    description: 'Search file contents using regex pattern.',
    sideEffects: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regex pattern to search for' },
        path: { type: 'string', description: 'File or directory to search (default: cwd)' },
        glob: { type: 'string', description: 'File glob filter (e.g. "*.ts")' },
      },
      required: ['pattern'],
    },
    execute: async ({ pattern, path, glob }, context) => {
      if (isToolAborted(hostSignal, context.signal)) return abortedToolResult();
      if (typeof pattern !== 'string' || !pattern) return { success: false, error: 'pattern is required' };
      try {
        new RegExp(pattern);
      } catch (e: unknown) {
        if (isWorkspacePathError(e)) return { success: false, error: e.message };
        return { success: false, error: e instanceof Error ? e.message : String(e) };
      }
      try {
        const matches = await files.search(pattern, path ? String(path) : '.', glob ? String(glob) : '*', hostSignal && context.signal ? AbortSignal.any([hostSignal, context.signal]) : hostSignal ?? context.signal);
        return { success: true, output: matches.map((match) => `${match.path}:${match.line}:${match.text}`).join('\n') || '(no matches)' };
      } catch (e: unknown) {
        if (isToolAbortError(e)) return abortedToolResult();
        return { success: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  };
}
