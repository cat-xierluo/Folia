import { act, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { useLocalMediaWarning } from './useLocalMediaWarning';

function Example() {
  const ref = useRef<HTMLDivElement>(null);
  const warning = useLocalMediaWarning(ref, '/case/note.md');
  return <><div ref={ref} data-testid="media" />{warning && <div role="status">{warning}</div>}</>;
}

it('shows and clears a visible warning when resolution succeeds', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () => { root.render(<Example />); });
  const media = host.querySelector('[data-testid="media"]')!;
  await act(async () => { media.dispatchEvent(new CustomEvent('folia-local-media-failure', { detail: 'oversize' })); });
  expect(host.querySelector('[role="status"]')?.textContent).toContain('20 MiB');
  await act(async () => { media.dispatchEvent(new CustomEvent('folia-local-media-failure', { detail: '' })); });
  expect(host.querySelector('[role="status"]')).toBeNull();
  await act(async () => { root.unmount(); });
});
