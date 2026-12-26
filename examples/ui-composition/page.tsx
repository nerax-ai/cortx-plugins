import { createRoot } from 'react-dom/client';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { CortxApiClient, SessionController, authenticatedFetch } from '@cortx-ai/client';
import { WebExtensionRuntime, type WebMount, type WebUiContribution } from '@cortx-ai/client/web-extension';
import type { UiProjection } from '@cortx-ai/sdk/ui';
import { manageExtension } from './management.js';

const api = new CortxApiClient('ops-example-only', location.origin);
const controller = new SessionController({ api, apiKey: 'ops-example-only', baseUrl: location.origin, createInitialSession: false, activateInitialSession: false });
const host = new WebExtensionRuntime(api.connection, document.body.dataset.project!);

/** A small public-API embedding, not a copy of the Cortx workbench. */
function Page() {
  const ui = useSyncExternalStore(host.subscribe, host.getSnapshot);
  const session = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const [error, setError] = useState('');
  const [telemetry, setTelemetry] = useState('');
  const [effects, setEffects] = useState({ mounted: 0, disposed: 0 });
  const invoke = (operation: () => Promise<unknown>) => { setError(''); void operation().catch(error => setError(String(error))); };
  useEffect(() => {
    host.start();
    invoke(async () => { await controller.start(); await controller.createSession({ toolMode: 'none' }); });
    const record = (event: Event) => {
      const phase = (event as CustomEvent<{ phase: 'mounted' | 'disposed' }>).detail.phase;
      setEffects(current => ({ ...current, [phase]: current[phase] + 1 }));
    };
    document.addEventListener('ops-ui-effect', record);
    return () => { document.removeEventListener('ops-ui-effect', record); controller.close(); void host.close(); };
  }, []);
  const sessionId = session.activeSessionId ?? undefined;
  const activity = session.agent.activity.filter(item => item.kind === 'tool').at(-1);
  const tool = activity ? [activity.id, activity.entry] as const : undefined;
  const message = session.agent.messages.currentText || session.agent.messages.turns.filter(turn => turn.role === 'assistant').at(-1)?.content;
  const pending = session.agent.pendingRequests?.[0];
  const manage = (type: 'plugin.disable' | 'plugin.enable' | 'plugin.uninstall') => invoke(async () => {
    await manageExtension(api.connection, { type, pluginId: 'ops-diagnostic' });
    await host.refresh();
  });
  return <main><h1>External operations composition</h1><p>Published packages · offline sample · independent Web root</p>
    <nav><button onClick={() => invoke(() => controller.createSession({ toolMode: 'none' }))}>New session</button>
      <select aria-label="Session" value={sessionId ?? ''} onChange={event => invoke(() => controller.activate(event.target.value))}>
        {session.sessions.map(item => <option value={item.id} key={item.id}>{item.id}</option>)}
      </select>
      <button disabled={!sessionId || session.agent.status === 'running' || Boolean(pending)} onClick={() => invoke(() => controller.send('Diagnose the controlled sample'))}>Run diagnosis</button>
      <button onClick={() => manage('plugin.disable')}>Disable extension</button>
      <button onClick={() => manage('plugin.enable')}>Enable extension</button>
      <button onClick={() => manage('plugin.uninstall')}>Uninstall extension</button>
      <button onClick={() => invoke(async () => { const response = await authenticatedFetch(api.connection, '/example/conflict', { method: 'POST' }); if (!response.ok) throw new Error('Conflict action failed'); await host.refresh(); })}>Toggle renderer conflict</button>
      <a href="/?late=1">Late mount probe</a>
    </nav>
    <p role="status">UI {ui.connected ? 'connected' : 'disconnected'} · agent {session.agent.status} · pending {session.agent.pendingRequests?.length ?? 0}</p>
    <p>Effects mounted {effects.mounted}; disposed {effects.disposed}</p>
    {error && <p role="alert">{error}</p>}
    {pending && <section aria-label="Diagnostic confirmation"><h2>{pending.prompt}</h2>
      <button onClick={() => invoke(() => controller.answerInteraction(pending.requestId, { status: 'answered', value: true }))}>Confirm details</button>
      <button onClick={() => invoke(() => controller.answerInteraction(pending.requestId, { status: 'answered', value: false }))}>Summary only</button>
      <button onClick={() => invoke(() => controller.answerInteraction(pending.requestId, { status: 'cancelled' }))}>Cancel request</button>
    </section>}
    <section aria-label="Extension commands">{ui.commands.map(command => <button key={`${command.owner}/${command.contributionId}`} disabled={!ui.connected} onClick={() => invoke(() => host.command(command.name))}>{command.name}</button>)}</section>
    {ui.items.filter(item => ['panel', 'settings'].includes(item.item.kind)).map(item => <Mount key={item.key} item={item} projection={{ sessionId }} />)}
    {tool && <section><h2>Actual tool state: {tool[1].status}{tool[1].isError ? ' / error' : ''}</h2>
      {ui.items.filter(item => item.item.kind === 'tool' && item.item.match === tool[1].toolName).length === 1
        ? <Mount key={`${sessionId}/${ui.items.find(item => item.item.kind === 'tool')!.key}`} item={ui.items.find(item => item.item.kind === 'tool')!} projection={{ sessionId, event: { type: 'tool_result', toolCallId: tool[0], result: tool[1].result, isError: tool[1].isError } }} />
        : <pre>Default tool result: {JSON.stringify(tool[1].result)}</pre>}
    </section>}
    {message && (ui.items.some(item => item.item.kind === 'message')
      ? <Mount key={`${sessionId}/${ui.items.find(item => item.item.kind === 'message')!.key}`} item={ui.items.find(item => item.item.kind === 'message')!} projection={{ sessionId, event: { type: 'text_delta', delta: message } }} />
      : <p>Default message: {message}</p>)}
    {ui.diagnostics.length > 0 && <pre aria-label="UI diagnostics">{JSON.stringify(ui.diagnostics, null, 2)}</pre>}
    <button onClick={() => invoke(async () => { const response = await authenticatedFetch(api.connection, '/example/status'); setTelemetry(JSON.stringify(await response.json(), null, 2)); })}>Read real business telemetry</button>
    <pre aria-label="Business telemetry">{telemetry}</pre>
  </main>;
}
function Mount({ item, projection }: { item: WebUiContribution; projection: UiProjection }) {
  const element = useRef<HTMLDivElement>(null);
  const mounted = useRef<WebMount | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const latest = useRef(projection); latest.current = projection;
  useEffect(() => {
    const lifetime = new AbortController();
    const container = document.createElement('div'); element.current!.append(container);
    void host.mount(item, container, latest.current, () => setFailed(true), lifetime.signal)
      .then(value => { if (lifetime.signal.aborted) void value.dispose(); else { mounted.current = value; void value.update?.(latest.current); } }).catch(() => setFailed(true));
    return () => { lifetime.abort(); void mounted.current?.dispose(); mounted.current = undefined; container.remove(); };
  }, [item.key, item.item.scope === 'session' ? projection.sessionId : undefined]);
  useEffect(() => { void mounted.current?.update?.(projection); }, [projection.sessionId, projection.event]);
  return <section><div ref={element} />{failed && <pre>Extension unavailable; original data: {JSON.stringify(projection.event)}</pre>}</section>;
}
createRoot(document.getElementById('root')!).render(<Page />);
