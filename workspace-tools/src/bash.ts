import type { Tool } from '@cortx-ai/sdk';
import { createRestrictedRunner } from './restricted-runner/index.js';
import type { WorkspaceServicePolicy } from './services/policy.js';
import { workspaceServicePolicy } from './services/policy.js';
import { abortedToolResult, isToolAborted } from './signals.js';

const DEFAULT_TIMEOUT_SECONDS = 120;
const ROOT_FIND_PATTERN = /(^|[;&|]\s*)find\s+(?:-\w+\s+)*\/(?:\s|$)/;

export function validateCommandScope(command: string): string | undefined {
  if (ROOT_FIND_PATTERN.test(command.trim())) {
    return 'Refusing to run an unbounded filesystem scan from /. Limit the command to the current workspace, for example: find . -name "file" or use the find tool.';
  }
  return undefined;
}

export function createBashTool(
  workingDirectory: string,
  hostSignal?: AbortSignal,
  policyInput: Partial<WorkspaceServicePolicy> = {},
): Tool {
  const policy = workspaceServicePolicy(workingDirectory, policyInput);
  return {
    name: 'bash',
    description: 'Execute a command in a separate restricted workspace worker. The worker uses sanitized environment, denied product storage, no ambient network, resource bounds, and fail-closed platform isolation.',
    sideEffects: 'destructive',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command to execute' },
        timeout: { type: 'number', description: 'Timeout in seconds (optional)' },
      },
      required: ['command'],
    },
    async execute({ command, timeout }, context) {
      if (isToolAborted(hostSignal, context.signal)) return abortedToolResult();
      if (typeof command !== 'string' || command.trim() === '') {
        return { success: false, error: 'Parameter "command" is required and must be a non-empty string.' };
      }
      const scopeError = validateCommandScope(command);
      if (scopeError) return { success: false, error: scopeError };
      const timeoutSeconds = timeout === undefined ? DEFAULT_TIMEOUT_SECONDS : Number(timeout);
      if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
        return { success: false, error: 'Parameter "timeout" must be a positive number of seconds.' };
      }
      const runner = await createRestrictedRunner({
        root: workingDirectory,
        deniedPaths: policy.deniedPaths,
        network: policy.network,
        environment: policy.environment,
      });
      if (!runner.support.available) {
        return { success: false, error: `Restricted shell capability unavailable: ${runner.support.reason ?? 'required isolation substrate is unavailable'}` };
      }
      const signal = anySignal([hostSignal, context.signal]);
      try {
        return await runner.run({ command, timeoutMs: timeoutSeconds * 1_000, signal });
      } finally {
        await runner.close();
      }
    },
  };
}

function anySignal(signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const active = signals.filter((signal): signal is AbortSignal => Boolean(signal));
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  return AbortSignal.any(active);
}

export async function checkShellAvailable(): Promise<boolean> {
  return (await import('./restricted-runner/index.js')).detectRestrictedRunnerSupport().then((support) => support.available);
}
