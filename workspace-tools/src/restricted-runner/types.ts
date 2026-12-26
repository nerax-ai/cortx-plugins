import type { WorkspaceEnvironmentPolicy, WorkspaceIsolationKind, WorkspaceNetworkPolicy, WorkspacePlatform } from '@cortx-ai/sdk';

export interface RestrictedRunnerPolicy {
  root: string;
  deniedPaths: string[];
  network: WorkspaceNetworkPolicy;
  environment: WorkspaceEnvironmentPolicy;
  maxOutputBytes?: number;
  maxProcesses?: number;
  maxOpenFiles?: number;
}

export interface RestrictedRunnerSupport {
  platform: WorkspacePlatform;
  architecture: string;
  isolation: WorkspaceIsolationKind;
  available: boolean;
  reason?: string;
}

export interface RestrictedCommandRequest {
  command: string;
  timeoutMs: number;
  signal?: AbortSignal;
  onOutput?: (stream: 'stdout' | 'stderr', text: string) => void;
}

export interface RestrictedCommandResult {
  success: boolean;
  output?: string;
  error?: string;
  exitCode?: number;
}

export interface RestrictedRunner {
  readonly support: RestrictedRunnerSupport;
  run(request: RestrictedCommandRequest): Promise<RestrictedCommandResult>;
  start?(request: RestrictedCommandRequest): Promise<RestrictedProcess>;
  close(reason?: unknown): void | Promise<void>;
}

export interface RestrictedProcess {
  readonly pid?: number;
  readonly result: Promise<RestrictedCommandResult>;
  setOutputListener(listener: (stream: 'stdout' | 'stderr', text: string) => void): void;
  write(input: string): void | Promise<void>;
  cancel(reason?: unknown): void | Promise<void>;
}
