import { createRoot } from 'react-dom/client';
import { useState } from 'react';
import type { WebExtensionModule, WebMountContext } from '@cortx-ai/client/web-extension';
import type { UiProjection } from '@cortx-ai/sdk/ui';

export function Surface({ kind, context, projection }: { kind: string; context: Pick<WebMountContext, 'command' | 'configure'>; projection: Readonly<UiProjection> }) {
  const [notice, setNotice] = useState('');
  const [target, setTarget] = useState('demo');
  const [paused, setPaused] = useState(false);
  const action = (operation: () => Promise<void>, success = 'Command completed') => { void operation().then(() => setNotice(success)).catch(error => setNotice(String(error))); };
  if (kind === 'settings') return <section className="ops"><h2>Operations settings</h2>
    <p>Writes the original Extension configuration; applying restarts its generation.</p>
    <form onSubmit={event => { event.preventDefault(); action(() => context.configure({ target, paused }), 'Configuration requested; waiting for reactivation.'); }}>
      <label>New target label <input value={target} onChange={event => setTarget(event.target.value)} /></label>
      <label><input type="checkbox" checked={paused} onChange={event => setPaused(event.target.checked)} /> Pause diagnosis through lifecycle policy</label>
      <button>Apply settings</button>
    </form><p role="status">{notice}</p></section>;
  if (kind === 'report') return <section className="ops"><h2>Read-only sample report</h2>
    <pre>{projection.event?.type === 'tool_result' ? JSON.stringify(projection.event.result, null, 2) : 'Run diagnosis to get a real tool result.'}</pre>
  </section>;
  if (kind === 'message') return <section className="ops"><h2>Operations response</h2><p>{projection.event?.type === 'text' ? projection.event.content
    : projection.event?.type === 'text_delta' ? projection.event.delta : 'Waiting for an actual agent message.'}</p></section>;
  return <section className="ops"><h2>Operations diagnostic</h2><p>OFFLINE / READ ONLY / CONTROLLED SAMPLE</p>
    <p>Session: {projection.sessionId ?? 'not selected'}</p>
    <button onClick={() => action(() => context.command('/ops-status'))}>Record status command</button>
    <p role="status">{notice}</p><p>The host starts runs. This panel does not register another command handler.</p></section>;
}

export const activate: WebExtensionModule['activate'] = host => {
  for (const kind of ['overview', 'settings', 'report', 'message']) host.register(kind, async context => {
    let root: ReturnType<typeof createRoot> | undefined;
    let font: FontFace | undefined;
    let disposed = false;
    let reportedMounted = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true; root?.unmount();
      if (font) document.fonts.delete(font);
      context.element.replaceChildren();
      if (reportedMounted) document.dispatchEvent(new CustomEvent('ops-ui-effect', { detail: { kind, phase: 'disposed' } }));
    };
    try {
      const [css, fontUrl] = await Promise.all([context.asset('theme'), context.asset('font')]);
      context.signal.throwIfAborted();
      const family = `OpsMono_${crypto.randomUUID().replaceAll('-', '')}`;
      font = await new FontFace(family, `url("${fontUrl}")`, { weight: '400' }).load();
      context.signal.throwIfAborted();
      document.fonts.add(font);
      const isolated = document.createElement('div');
      isolated.dataset.opsRoot = kind; isolated.dataset.fontStatus = font.status; isolated.dataset.fontFamily = family;
      const shadow = isolated.attachShadow({ mode: 'open' });
      const style = document.createElement('link'); style.rel = 'stylesheet'; style.href = css;
      const mount = document.createElement('div'); mount.style.fontFamily = `${family}, monospace`;
      shadow.append(style, mount); context.element.append(isolated);
      root = createRoot(mount);
      const update = (projection: Readonly<UiProjection>) => root!.render(<Surface kind={kind} context={context} projection={projection} />);
      update(context.projection);
      reportedMounted = true;
      document.dispatchEvent(new CustomEvent('ops-ui-effect', { detail: { kind, phase: 'mounted' } }));
      // Explicit race probe: use ?late=1, disable before this factory returns.
      if (new URL(location.href).searchParams.get('late') === '1') await new Promise(resolve => setTimeout(resolve, 1500));
      return { update, dispose };
    } catch (error) { dispose(); throw error; }
  });
};
