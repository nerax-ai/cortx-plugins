import type { ToolResult } from '@cortx-ai/sdk';

export const ABORTED_TOOL_RESULT: Readonly<ToolResult> = Object.freeze({
  success: false,
  error: 'Command aborted.',
});

export function isToolAborted(hostSignal?: AbortSignal, toolSignal?: AbortSignal): boolean {
  return hostSignal?.aborted === true || toolSignal?.aborted === true;
}

export function abortedToolResult(): ToolResult {
  return { ...ABORTED_TOOL_RESULT };
}

export class ToolAbortedError extends Error {
  constructor() {
    super('Tool operation aborted');
    this.name = 'AbortError';
  }
}

export function throwIfToolAborted(hostSignal?: AbortSignal, toolSignal?: AbortSignal): void {
  if (isToolAborted(hostSignal, toolSignal)) throw new ToolAbortedError();
}

export function isToolAbortError(error: unknown): error is ToolAbortedError {
  return error instanceof ToolAbortedError;
}
