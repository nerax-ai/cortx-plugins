import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { UiProjection } from '@cortx-ai/sdk/ui';
import { Surface } from './web.js';

const context = { async command() {}, async configure() {} };
function message(event?: UiProjection['event']) {
  return renderToStaticMarkup(<Surface kind="message" context={context} projection={{ event }} />);
}
test('message renderer displays complete workspace messages, including restored history', () => {
  const html = message({ type: 'text', content: 'Complete response from the real workbench' });
  expect(html).toContain('Complete response from the real workbench');
  expect(html).not.toContain('Waiting for an actual agent message.');
});
test('message renderer also displays the sample host text delta', () => {
  expect(message({ type: 'text_delta', delta: 'Actual incremental response' })).toContain('Actual incremental response');
});
test('message rendering escapes untrusted content and preserves empty messages', () => {
  const html = message({ type: 'text', content: '<script>untrusted</script>' });
  expect(html).toContain('&lt;script&gt;untrusted&lt;/script&gt;');
  expect(html).not.toContain('<script>');
  expect(message({ type: 'text', content: '' })).not.toContain('Waiting for an actual agent message.');
  expect(message()).toContain('Waiting for an actual agent message.');
});
