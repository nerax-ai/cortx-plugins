import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { Box, Text, render, useInput } from 'ink';
import { AgentStore } from '@cortx-ai/client';
import { ProjectDomain, CortxRuntime } from '@cortx-ai/runtime';
import { createTuiHost, createLocalRuntimeSession, defineTuiContributionBinding } from '@cortx-ai/tui';
import { createMemoryPluginRuntimeDomain, MemoryPluginSecretsBackend, type DeclarativePlugin } from '@nerax-ai/plugin';
import { createOpsComposition, OPS_ID, opsContributions } from './ops.js';
import { controlledLanguage } from './language.js';

/** The business has no TUI import. This host explicitly adds its Ink presentation. */
export async function createOpsTui() {
  const root = await mkdtemp(join(tmpdir(), 'ops-tui-'));
  const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({ runtimeDomainId: 'ops-tui', root: join(root, 'domain'), secretsBackend: new MemoryPluginSecretsBackend('ops-tui') }) });
  const ops = createOpsComposition();
  const effects = { mounted: 0, disposed: 0 };
  function Panel({ status }: { status: string }) {
    useEffect(() => { effects.mounted++; return () => { effects.disposed++; }; }, []);
    return <Text color="cyan">{`OPS VIEW / ${ops.snapshot().target} / ${status} / controlled sample`}</Text>;
  }
  function Settings({ configure }: { configure(configuration: { target: string; paused: boolean }): Promise<void> }) {
    const [error, setError] = useState('');
    useInput(input => { if (input === 's') void configure({ target: 'staging', paused: false }).catch(error => setError(String(error))); });
    return <Text>{`OPS SETTINGS / [s] target=staging ${error}`}</Text>;
  }
  const plugin: DeclarativePlugin = {
    ...ops.plugin,
    manifest: { ...ops.plugin.manifest, contributes: { ...ops.plugin.manifest.contributes,
      'tui.view': [{ id: 'overview', executable: true }, { id: 'settings', executable: true }],
      'tui.renderer': [{ id: 'report', executable: true }],
    } },
    setup(ctx) {
      ops.plugin.setup(ctx);
      ctx.bind(defineTuiContributionBinding('tui.view', 'overview', () => ({ title: 'Operations', kind: 'panel', scope: 'application', render: ({ state }) => <Panel status={state.status} /> })));
      ctx.bind(defineTuiContributionBinding('tui.view', 'settings', () => ({ title: 'Operations settings', kind: 'settings', scope: 'application', render: ({ configure }) => <Settings configure={configure} /> })));
      ctx.bind(defineTuiContributionBinding('tui.renderer', 'report', () => ({ eventType: 'tool_result', toolName: 'ops_diagnose', render: event => event.type === 'tool_result' ? <Text>{`OPS TOOL RESULT / ${JSON.stringify(event.result)}`}</Text> : undefined })));
    },
  };
  await project.register(plugin);
  const runtime = new CortxRuntime({ language: controlledLanguage as unknown as ConstructorParameters<typeof CortxRuntime>[0]['language'], model: 'controlled', projectDomain: project,
    contributions: opsContributions, toolMode: 'none', workspaceProviderRequired: false, defaultWorkingDirectory: root, allowedWorkspaceRoots: [root],
    capabilities: { skills: false, subAgents: false, approval: false },
  });
  const session = await createLocalRuntimeSession({ runtime });
  const host = await createTuiHost({ session }); // Uses the same ProjectDomain, not a parallel registry.
  const store = new AgentStore(); store.reset(session.getInfo().id);
  const subscription = session.subscribe(event => store.dispatch(event));
  return { root, project, runtime, host, store, ops, effects,
    async close() {
      try { await subscription.close(); await host.close(); }
      finally { store.dispose(); await runtime.close(); await project.close(); await rm(root, { recursive: true, force: true }); }
    },
  };
}
export type OpsTui = Awaited<ReturnType<typeof createOpsTui>>;

/** Thin Ink embedding: original registry/adapter/store own all business state. */
export function OpsTerminal({ app }: { app: OpsTui }) {
  const snapshot = useSyncExternalStore(app.host.registry.subscribe, app.host.registry.getSnapshot);
  const state = useSyncExternalStore(listener => app.store.onChange(listener), () => app.store.getState());
  const [error, setError] = useState('');
  const request = state.pendingRequests?.[0];
  const invoke = (operation: () => Promise<unknown>) => { void operation().catch(error => setError(String(error))); };
  useInput(input => {
    if (request) {
      if (request.interaction.kind === 'confirm' && ['y', 'n', 'x'].includes(input)) invoke(() => app.host.sessions.current.answerInteraction!(request.requestId,
        input === 'x' ? { status: 'cancelled' } : { status: 'answered', value: input === 'y' }));
      return;
    }
    if (input === 'r') invoke(() => app.host.sessions.current.prompt('Diagnose the controlled sample'));
    if (input === 'c') invoke(() => app.host.registry.executeCommand('/ops-status', '', { abort() {} }));
    if (input === 'd' || input === 'e') invoke(async () => {
      const mutation = await app.project.registry[input === 'd' ? 'disable' : 'enable'](OPS_ID);
      if (!mutation.accepted || (await mutation.operation.wait()).status !== 'succeeded') throw new Error('Extension action rejected');
    });
    if (input === 'u') invoke(() => app.host.registry.unregisterPlugin(OPS_ID));
  });
  const activity = state.activity.filter(item => item.kind === 'tool').at(-1);
  const lastTool = activity ? [activity.id, activity.entry] as const : undefined;
  const renderer = lastTool && snapshot.renderers.find(item => item.eventType === 'tool_result' && item.toolName === lastTool[1].toolName);
  return <Box flexDirection="column"><Text bold>Operations sample · r run · c command · d disable · e enable · u uninstall</Text>
    <Text>{`Commands: ${snapshot.commands.map(command => command.name).join(' ')}`}</Text>
    {snapshot.views.map(entry => <Box key={`${entry.key}@${entry.generation}:${entry.view.scope === 'session' ? state.sessionId : 'application'}`}>
      {entry.view.render({ state: { ...state, scrollOffset: 0, autoFollow: true, activeAgentView: null }, configure: configuration => app.host.registry.configure(entry, configuration) })}
    </Box>)}
    {request && <Text color="yellow">{`${request.prompt} [y] details / [n] summary / [x] cancel`}</Text>}
    {lastTool && <><Text>{`Actual tool state: ${lastTool[1].status}${lastTool[1].isError ? ' / error' : ''}`}</Text>
      {renderer ? renderer.render({ type: 'tool_result', toolCallId: lastTool[0], result: lastTool[1].result, isError: lastTool[1].isError }) : <Text>{`DEFAULT TOOL RESULT / ${JSON.stringify(lastTool[1].result)}`}</Text>}
    </>}
    <Text>{state.messages.currentText || state.messages.turns.filter(turn => turn.role === 'assistant').at(-1)?.content || ''}</Text>
    {error && <Text color="red">{error}</Text>}
  </Box>;
}
if (import.meta.main) {
  const app = await createOpsTui();
  const terminal = render(<OpsTerminal app={app} />);
  await terminal.waitUntilExit();
  await app.close();
}
