import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHeadlessDiagnostic } from './headless.js';

// @ts-expect-error Headless must not load DOM declarations transitively.
type NoDom = HTMLElement;

test('the same Extension runs from a UI-free install without fake approval', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ops-headless-'));
  const host = await createHeadlessDiagnostic(root);
  try {
    const events = [];
    for await (const event of host.agent.run('diagnose')) events.push(event);
    assert(events.some(event => event.type === 'tool_completed' && event.outcome === 'success'));
    assert.equal(host.snapshot().lifecycleCalls, 1);
    assert.deepEqual(host.snapshot().reports[0]?.interaction, { status: 'unavailable' });
    assert.equal(host.snapshot().reports[0]?.mode, 'summary');
    for (const name of ['react', 'ink', '@cortx-ai/tui', '@cortx-ai/client', '@cortx-ai/server']) {
      assert.throws(() => import.meta.resolve(name));
    }
  } finally { await host.close(); await rm(root, { recursive: true, force: true }); }
  assert.equal(host.snapshot().activations, host.snapshot().cleanups);
});
