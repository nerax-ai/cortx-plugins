import type { AgentLanguageClient } from '@cortx-ai/sdk';

/** Deterministic offline driver. It is intentionally not a provider or model mock registry. */
export const controlledLanguage: AgentLanguageClient = {
  async *stream(request) {
    const done = request.messages.at(-1)?.role === 'tool';
    if (done) {
      yield { type: 'text-start', id: 'summary' };
      yield { type: 'text-delta', id: 'summary', delta: 'Read-only diagnostic completed. ' };
      yield { type: 'text-delta', id: 'summary', delta: 'The report is a controlled sample, not live infrastructure.' };
      yield { type: 'text-end', id: 'summary' };
    } else {
      const id = `ops-call-${request.messages.filter(message => message.role === 'user').length}`;
      yield { type: 'tool-input-start', id, toolName: 'ops_diagnose' };
      yield { type: 'tool-input-delta', id, delta: '{}' };
      yield { type: 'tool-input-end', id };
    }
    yield { type: 'finish', finishReason: done ? 'stop' : 'tool-calls', usage: {
      inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, reasoning: undefined },
    } };
  },
};
