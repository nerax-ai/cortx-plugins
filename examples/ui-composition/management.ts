import { authenticatedFetch, type HttpConnection } from '@cortx-ai/client';
import type { PluginAdminAction, PluginAdminResult } from '@synax-ai/sdk';

/** Acceptance is not completion. Observe the original operation, with a deadline. */
export async function manageExtension(connection: HttpConnection, action: Extract<PluginAdminAction, { pluginId: string }>) {
  const signal = AbortSignal.timeout(10_000);
  const execute = async (value: PluginAdminAction) => {
    const response = await authenticatedFetch(connection, '/api/plugins/actions', { method: 'POST', signal, body: JSON.stringify(value) });
    const result = await response.json() as PluginAdminResult;
    if (!response.ok || !result.ok) throw new Error(result.ok ? 'Extension request failed' : result.error.message);
    return result.data;
  };
  const accepted = await execute(action);
  if (!('accepted' in accepted) || !accepted.accepted) throw new Error('Extension revision conflict');
  const operation = await execute({ type: 'operation.wait', operationId: accepted.operationId, timeoutMs: 5000 });
  if (!('status' in operation) || operation.status !== 'succeeded') throw new Error('Extension operation did not succeed');
  return operation;
}
