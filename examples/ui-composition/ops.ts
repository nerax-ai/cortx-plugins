import { definePlugin } from '@nerax-ai/plugin';
import { defineContributionBinding, type InteractionResult, type CortxContributionConfig, type UiItem } from '@cortx-ai/sdk';

export const OPS_ID = 'ops-diagnostic';
export const opsWebItems: UiItem[] = [
  { id: 'overview', kind: 'panel', title: 'Operations', scope: 'application' },
  { id: 'settings', kind: 'settings', title: 'Operations settings', scope: 'application' },
  { id: 'report', kind: 'tool', title: 'Operations report', match: 'ops_diagnose', scope: 'session' },
  { id: 'message', kind: 'message', title: 'Operations message', match: 'assistant', scope: 'session' },
];
export const opsContributions: CortxContributionConfig[] = [
  { use: `${OPS_ID}/diagnose` }, { use: `${OPS_ID}/read-only-policy` },
];
export interface DiagnosticReport {
  target: string;
  mode: 'summary' | 'details';
  source: 'controlled-sample';
  checks: string[];
  interaction: InteractionResult;
}

/** Host-owned demo telemetry, not a second plugin/session/configuration store. */
export function createOpsComposition() {
  const telemetry = { target: 'demo', paused: false, activations: 0, cleanups: 0, commandCalls: 0, lifecycleCalls: 0, reports: [] as DiagnosticReport[], interactions: [] as InteractionResult[], attempts: [] as Array<{ sessionId: string; runId?: number; toolCallId: string; hasUI: boolean; aborted: boolean }> };
  const plugin = definePlugin({
    manifest: {
      manifestVersion: 1, id: OPS_ID, name: 'Read-only ops diagnosis', version: '1.0.0', runtime: { main: 'inline' },
      config: { fields: [{ name: 'target', type: 'string', default: 'demo' }, { name: 'paused', type: 'boolean', default: false }] },
      contributes: {
        'agent.tool': [{ id: 'diagnose', executable: true }],
        'agent.lifecycle': [{ id: 'read-only-policy', executable: true }],
        'runtime.command': [{ id: 'status', executable: true }],
        'web.extension': [{ id: 'web', executable: true }],
      },
    },
    setup(ctx) {
      const target = String(ctx.configuration.target ?? 'demo');
      const paused = ctx.configuration.paused === true;
      Object.assign(telemetry, { target, paused });
      telemetry.activations++;
      ctx.effect(() => () => { telemetry.cleanups++; }, 'ops-telemetry');
      ctx.bind(defineContributionBinding('agent.tool', 'diagnose', (_options, host) => ({
        name: 'ops_diagnose', description: 'Read a controlled operations sample; never execute shell, network or remediation.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false }, sideEffects: 'none',
        async execute(_input, context) {
          host.signal.throwIfAborted();
          telemetry.attempts.push({ sessionId: context.sessionId, runId: context.runId, toolCallId: context.toolCallId, hasUI: context.ui?.hasUI ?? false, aborted: context.signal?.aborted ?? false });
          const interaction = await context.ui!.interact({ kind: 'confirm', prompt: `Include detailed read-only sample for ${target}?` }, { signal: context.signal, timeoutMs: 60_000 });
          telemetry.interactions.push(interaction);
          if (interaction.status === 'aborted' || interaction.status === 'timeout' || interaction.status === 'failed') {
            return { success: false, error: `Diagnostic interaction ${interaction.status}` };
          }
          const detailed = interaction.status === 'answered' && interaction.value === true;
          host.signal.throwIfAborted();
          const report: DiagnosticReport = {
            target, mode: detailed ? 'details' : 'summary', source: 'controlled-sample', interaction,
            checks: detailed ? ['service: healthy (sample)', 'disk: 42% (sample)', 'latency: 18ms (sample)'] : ['service: healthy (sample)'],
          };
          telemetry.reports.push(report);
          return { success: true, output: JSON.stringify(report) };
        },
      })));
      ctx.bind(defineContributionBinding('agent.lifecycle', 'read-only-policy', () => ({
        authorizeToolCall(input) {
          if (input.tool?.name !== 'ops_diagnose') return { action: 'allow' };
          telemetry.lifecycleCalls++;
          return paused ? { action: 'deny', reason: 'Operations diagnosis is paused by extension configuration' } : { action: 'allow' };
        },
      })));
      ctx.bind(defineContributionBinding('runtime.command', 'status', () => ({
        name: '/ops-status', description: 'Record one read-only operations status request',
        handler(_args, call) { call.signal?.throwIfAborted(); telemetry.commandCalls++; },
      })));
      ctx.bind(defineContributionBinding('web.extension', 'web', () => ({ entry: 'main', items: structuredClone(opsWebItems) })));
    },
  });
  return { plugin, snapshot: () => structuredClone(telemetry) };
}
export type OpsComposition = ReturnType<typeof createOpsComposition>;
