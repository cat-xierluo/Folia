import { expect, it } from 'vitest';
import { sanitizeForVditor } from './sanitizeService';

it('retains a resolvable old media reference in the rendered preview', () => {
  const input = `<video controls src="asset://localhost/${encodeURIComponent('/case/clip.mp4')}"></video>`;
  const output = sanitizeForVditor(input);
  expect(output).toContain('data-folia-legacy-src=');
  expect(output).not.toContain(' src=');
  expect(input).toContain('asset:');
});
