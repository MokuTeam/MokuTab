// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { isChromeManifestVersion } from '../wxt.config';

describe('CHROME_EXTENSION_VERSION check', () => {
  it('takes 1 to 4 parts of 0 to 65535 without leading zeros', () => {
    for (const ok of [
      '2',
      '2.13',
      '2.13.1',
      '2.13.1.1',
      '0.0.0.0',
      '65535.10000.1',
      '2.13.1.65535',
    ]) {
      expect(isChromeManifestVersion(ok)).toBe(true);
    }
    for (const bad of [
      '',
      '2.',
      '02.1',
      '2.013',
      '65536',
      '2.123456',
      '2.13.1.1.1',
      '2.13.a',
      '2..1',
      '-1',
    ]) {
      expect(isChromeManifestVersion(bad)).toBe(false);
    }
  });
});
