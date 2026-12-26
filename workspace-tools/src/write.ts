import type { Tool } from '@cortx-ai/sdk';
import { isWorkspacePathError } from './path-safety.js';
import { abortedToolResult, isToolAborted } from './signals.js';
import { WorkspaceFileService } from './services/files.js';
import { workspaceServicePolicy, type WorkspaceServicePolicy } from './services/policy.js';

export function createWriteTool(workingDirectory: string, hostSignal?: AbortSignal, policyInput: Partial<WorkspaceServicePolicy> = {}): Tool {
  const files = new WorkspaceFileService(workingDirectory, workspaceServicePolicy(workingDirectory, policyInput));
  return {
    name: 'write',
    description: 'Write content to a file. Creates parent directories if needed.',
    sideEffects: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path (relative or absolute)' },
        content: { type: 'string', description: 'Content to write' },
      },
      required: ['path', 'content'],
    },
    execute: async ({ path, content }, context) => {
      if (isToolAborted(hostSignal, context.signal)) return abortedToolResult();
      if (typeof path !== 'string' || typeof content !== 'string')
        return { success: false, error: 'path and content must be strings' };
      try {
        await files.writeText(path, content, hostSignal && context.signal ? AbortSignal.any([hostSignal, context.signal]) : hostSignal ?? context.signal);
      } catch (error) {
        if (isWorkspacePathError(error)) return { success: false, error: error.message };
        throw error;
      }
      return { success: true, output: `Wrote ${content.length} bytes to ${path}` };
    },
  };
}
