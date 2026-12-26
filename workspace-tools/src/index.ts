import {
  definePlugin,
  WORKSPACE_PROVIDER_CONTRIBUTION,
  type CortxContributionHostContext,
  type CortxPluginContext,
  type JsonObject,
  type PluginManifest,
} from '@cortx-ai/sdk';
import manifest from '../manifest.json';
import { createBashTool } from './bash.js';
import { createReadTool } from './read.js';
import { createWriteTool } from './write.js';
import { createEditTool } from './edit.js';
import { createGrepTool } from './grep.js';
import { createFindTool } from './find.js';
import { createLsTool } from './ls.js';
import { createProviderBoundary, hostWorkspacePolicy } from './services/policy.js';
import { WorkspaceToolsProvider } from './services/provider.js';

export { createBashTool } from './bash.js';
export { createReadTool } from './read.js';
export { createWriteTool } from './write.js';
export { buildFileEditDetails, createEditTool } from './edit.js';
export type { FileDiffLine, FileEditDetails } from './edit.js';
export { createGrepTool } from './grep.js';
export { createFindTool } from './find.js';
export { createLsTool } from './ls.js';
export { WorkspaceGitService, WorkspaceGitServiceError } from './services/git.js';
export { WorkspaceBrowserService } from './services/browser.js';
export { WorkspaceProcessService } from './services/process.js';
export type {
  WorkspaceGitDiffInput,
  WorkspaceGitMutationInput,
  WorkspaceGitServiceErrorCode,
  WorkspaceGitStatusResult,
} from './services/git.js';

const AGENT_TOOL = 'agent.tool' as const;
export const WORKSPACE_TOOLS_PLUGIN_ID = '@cortx-ai/workspace-tools';
export const WORKSPACE_TOOL_IDS = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'] as const;
export type WorkspaceToolId = (typeof WORKSPACE_TOOL_IDS)[number];

function readWorkspaceDirectory(options: Readonly<JsonObject>, host?: Pick<CortxContributionHostContext, 'workingDirectory'>): string {
  if ('cwd' in options) throw new Error('workspace-tools no longer supports cwd; workingDirectory is required');
  const unknown = Object.keys(options).filter((key) => key !== 'workingDirectory');
  if (unknown.length > 0) throw new Error(`workspace-tools received unknown options: ${unknown.join(', ')}`);
  const workingDirectory = options.workingDirectory;
  if (typeof workingDirectory === 'string' && workingDirectory.trim()) {
    if (host?.workingDirectory && host.workingDirectory !== workingDirectory) {
      throw new Error('workspace-tools workingDirectory does not match the Host workspace');
    }
    return workingDirectory;
  }
  if (host?.workingDirectory) return host.workingDirectory;
  throw new Error('workspace-tools requires a non-empty workingDirectory option');
}

export function setup(ctx: CortxPluginContext): void {
  ctx.bind({
    type: WORKSPACE_PROVIDER_CONTRIBUTION,
    id: 'provider',
    factory: async (_options, host) => {
      const workingDirectory = readWorkspaceDirectory({}, host);
      const policy = hostWorkspacePolicy(workingDirectory, host);
      const boundary = host.workspace ?? await createProviderBoundary(workingDirectory, policy);
      return WorkspaceToolsProvider.create(boundary, policy);
    },
  });
  ctx.bind({ type: AGENT_TOOL, id: 'read', factory: (options, host) => {
    const root = readWorkspaceDirectory(options, host); return createReadTool(root, host.signal, hostWorkspacePolicy(root, host));
  } });
  ctx.bind({ type: AGENT_TOOL, id: 'bash', factory: (options, host) => {
    const root = readWorkspaceDirectory(options, host); return createBashTool(root, host.signal, hostWorkspacePolicy(root, host));
  } });
  ctx.bind({ type: AGENT_TOOL, id: 'edit', factory: (options, host) => {
    const root = readWorkspaceDirectory(options, host); return createEditTool(root, host.signal, hostWorkspacePolicy(root, host));
  } });
  ctx.bind({ type: AGENT_TOOL, id: 'write', factory: (options, host) => {
    const root = readWorkspaceDirectory(options, host); return createWriteTool(root, host.signal, hostWorkspacePolicy(root, host));
  } });
  ctx.bind({ type: AGENT_TOOL, id: 'grep', factory: (options, host) => {
    const root = readWorkspaceDirectory(options, host); return createGrepTool(root, host.signal, hostWorkspacePolicy(root, host));
  } });
  ctx.bind({ type: AGENT_TOOL, id: 'find', factory: (options, host) => {
    const root = readWorkspaceDirectory(options, host); return createFindTool(root, host.signal, hostWorkspacePolicy(root, host));
  } });
  ctx.bind({ type: AGENT_TOOL, id: 'ls', factory: (options, host) => {
    const root = readWorkspaceDirectory(options, host); return createLsTool(root, host.signal, hostWorkspacePolicy(root, host));
  } });
}

export default definePlugin({ manifest: manifest as PluginManifest, setup });
