import type { Tool } from '@cortx-ai/sdk';
import { isWorkspacePathError } from './path-safety.js';
import { abortedToolResult, isToolAbortError, isToolAborted } from './signals.js';
import { WorkspaceFileService } from './services/files.js';
import { workspaceServicePolicy, type WorkspaceServicePolicy } from './services/policy.js';

export function createFindTool(workingDirectory: string, hostSignal?: AbortSignal, policyInput: Partial<WorkspaceServicePolicy> = {}): Tool {
  const files = new WorkspaceFileService(workingDirectory, workspaceServicePolicy(workingDirectory, policyInput));
  return {
    name: 'find',
    description: 'Find files by name pattern.',
    sideEffects: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Filename glob pattern (e.g. "*.ts")' },
        path: { type: 'string', description: 'Directory to search (default: cwd)' },
      },
      required: ['pattern'],
    },
    execute: async ({ pattern, path }, context) => {
      if (isToolAborted(hostSignal, context.signal)) return abortedToolResult();
      if (typeof pattern !== 'string' || !pattern) return { success: false, error: 'pattern is required' };
      try {
        const matches = await files.find(pattern, path ? String(path) : '.', hostSignal && context.signal ? AbortSignal.any([hostSignal, context.signal]) : hostSignal ?? context.signal);
        return { success: true, output: matches.join('\n') || '(no files found)' };
      } catch (e: unknown) {
        if (isWorkspacePathError(e)) return { success: false, error: e.message };
        if (isToolAbortError(e)) return abortedToolResult();
        return { success: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
  };
}
