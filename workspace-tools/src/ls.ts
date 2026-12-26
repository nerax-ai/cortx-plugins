import type { Tool } from '@cortx-ai/sdk';
import { isWorkspacePathError } from './path-safety.js';
import { abortedToolResult, isToolAborted } from './signals.js';
import { WorkspaceFileService } from './services/files.js';
import { workspaceServicePolicy, type WorkspaceServicePolicy } from './services/policy.js';

export function createLsTool(workingDirectory: string, hostSignal?: AbortSignal, policyInput: Partial<WorkspaceServicePolicy> = {}): Tool {
  const files = new WorkspaceFileService(workingDirectory, workspaceServicePolicy(workingDirectory, policyInput));
  return {
    name: 'ls',
    description: 'List directory contents.',
    sideEffects: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path (default: cwd)' },
      },
    },
    execute: async ({ path }, context) => {
      if (isToolAborted(hostSignal, context.signal)) return abortedToolResult();
      let entries: Awaited<ReturnType<WorkspaceFileService['list']>>;
      try {
        entries = await files.list(typeof path === 'string' ? path : '.', hostSignal && context.signal ? AbortSignal.any([hostSignal, context.signal]) : hostSignal ?? context.signal);
      } catch (error) {
        if (isWorkspacePathError(error)) return { success: false, error: error.message };
        throw error;
      }
      if (isToolAborted(hostSignal, context.signal)) return abortedToolResult();
      const output = entries.map((entry) => (entry.kind === 'directory' ? `${entry.name}/` : entry.name)).join('\n');
      return { success: true, output: output || '(empty)' };
    },
  };
}
