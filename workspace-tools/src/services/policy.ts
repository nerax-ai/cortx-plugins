import type {
  CortxContributionHostContext,
  WorkspaceEnvironmentPolicy,
  WorkspaceNetworkPolicy,
  WorkspaceProviderBoundary,
} from '@cortx-ai/sdk';
import { realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export interface WorkspaceServicePolicy {
  deniedPaths: string[];
  network: WorkspaceNetworkPolicy;
  environment: WorkspaceEnvironmentPolicy;
}

export function workspaceServicePolicy(
  workingDirectory: string,
  input: Partial<WorkspaceServicePolicy> = {},
): WorkspaceServicePolicy {
  return {
    deniedPaths: [...new Set(input.deniedPaths ?? [join(workingDirectory, '.cortx')])],
    network: input.network ?? { mode: 'deny' },
    environment: input.environment ?? { allow: ['PATH', 'LANG', 'LC_ALL', 'TMPDIR'] },
  };
}

export function hostWorkspacePolicy(
  workingDirectory: string,
  host: Pick<CortxContributionHostContext, 'workspace'>,
): WorkspaceServicePolicy {
  const boundary = host.workspace;
  if (boundary && resolve(boundary.root) !== resolve(workingDirectory)) {
    throw new Error('workspace-tools Host boundary does not match workingDirectory');
  }
  return workspaceServicePolicy(workingDirectory, boundary ?? {});
}

export async function createProviderBoundary(
  workingDirectory: string,
  policy: WorkspaceServicePolicy,
): Promise<WorkspaceProviderBoundary> {
  const root = resolve(workingDirectory);
  return {
    root,
    realRoot: await realpath(root),
    deniedPaths: [...policy.deniedPaths],
    network: structuredClone(policy.network),
    environment: structuredClone(policy.environment),
  };
}
