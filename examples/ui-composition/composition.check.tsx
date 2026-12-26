import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryPluginSecretsBackend, createMemoryPluginRuntimeDomain } from '@nerax-ai/plugin';
import { ProjectDomain, CortxRuntime } from '@cortx-ai/runtime';
import { createOpsComposition, OPS_ID, opsContributions } from './ops.js';
import { controlledLanguage } from './language.js';
import { PassThrough, Writable } from 'node:stream';
import { render } from 'ink';
import { createOpsTui, OpsTerminal } from './tui.js';

test('one real Extension supplies the tool, lifecycle, command and configuration; headless is explicit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ops-business-'));
  const project = new ProjectDomain({ domain: createMemoryPluginRuntimeDomain({ runtimeDomainId: 'ops-test', root, secretsBackend: new MemoryPluginSecretsBackend('ops-test') }) });
  const ops = createOpsComposition();
  await project.register(ops.plugin, { configuration: { target: 'staging' } });
  const runtime = new CortxRuntime({ language: controlledLanguage as unknown as ConstructorParameters<typeof CortxRuntime>[0]['language'], model: 'controlled', projectDomain: project, contributions: opsContributions,
    toolMode: 'none', workspaceProviderRequired: false, defaultWorkingDirectory: root, allowedWorkspaceRoots: [root], capabilities: { approval: false, skills: false, subAgents: false } });
  try {
    expect((await project.resolveContribution('agent.tool', `${OPS_ID}/diagnose`)).canonicalId).toBe(`${OPS_ID}/diagnose`);
    const session = await runtime.createSession();
    await runtime.prompt(session.id, 'diagnose');
    await until(() => ops.snapshot().reports.length === 1 && !runtime.getSession(session.id).isRunning);
    expect(ops.snapshot().reports[0]).toMatchObject({ target: 'staging', interaction: { status: 'unavailable' }, mode: 'summary' });
    expect(ops.snapshot().lifecycleCalls).toBe(1);
  } finally { await runtime.close(); await project.close(); await rm(root, { recursive: true, force: true }); }
});

async function until(predicate: () => boolean, timeout = 3000) {
  const end = Date.now() + timeout;
  while (!predicate() && Date.now() < end) await Bun.sleep(10);
  expect(predicate()).toBe(true);
}

test('public TUI host renders real Ink, answers by keyboard, configures, disables and releases owned roots', async () => {
  const app = await createOpsTui();
  const stdin = new PassThrough();
  Object.assign(stdin, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  let output = '';
  const stdout = new Writable({ write(chunk, _encoding, done) { output += String(chunk); done(); } });
  Object.assign(stdout, { columns: 120, rows: 60, isTTY: false });
  const ink = render(<OpsTerminal app={app} />, { stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as NodeJS.WriteStream, stderr: stdout as NodeJS.WriteStream, debug: true, exitOnCtrlC: false, patchConsole: false });
  try {
    await until(() => output.includes('OPS VIEW / demo'));
    expect(app.ops.snapshot().activations).toBe(1); // host borrows Runtime's domain.
    stdin.write('r');
    await until(() => output.includes('Include detailed read-only sample for demo?'));
    stdin.write('y');
    await until(() => output.includes('OPS TOOL RESULT') && app.ops.snapshot().reports.length === 1);
    expect(app.ops.snapshot().reports[0]).toMatchObject({ mode: 'details', interaction: { status: 'answered', value: true } });
    stdin.write('c'); await until(() => app.ops.snapshot().commandCalls === 1);
    stdin.write('s'); await until(() => app.ops.snapshot().target === 'staging');
    await until(() => output.includes('OPS VIEW / staging'));
    const staleCommand = app.host.registry.getCommands().find(command => command.name === '/ops-status')!;
    output = ''; stdin.write('d');
    await until(() => !app.host.registry.getSnapshot().views.length && app.effects.disposed >= 2);
    await until(() => output.includes('DEFAULT TOOL RESULT'));
    expect(output).not.toContain('OPS VIEW / staging');
    await expect(staleCommand.handler('', { abort() {} })).rejects.toThrow();
    output = ''; stdin.write('e'); await until(() => output.includes('OPS VIEW / staging'));
    stdin.write('u'); await until(() => app.host.registry.getSnapshot().views.length === 0);
    await until(() => app.effects.disposed === app.effects.mounted);
    expect(app.ops.snapshot().cleanups).toBe(app.ops.snapshot().activations);
    expect(app.host.registry.getCommands().some(command => command.name === '/ops-status')).toBe(false);
  } finally { ink.unmount(); await app.close(); stdin.destroy(); stdout.destroy(); }
});
