import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileReportStore, type UnsentReport } from './share-reports';

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-reports-'));
  file = path.join(dir, 'ns-share-reports.json');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const report: UnsentReport = {
  take_id: 'take-0000000001',
  profile: 'work',
  host: '1234567.app.netsuite.com',
  grantId: 'g1',
  takeIds: ['take-0000000001'],
  erased: 'not_written',
  body: {
    grant_id: 'g1',
    take_id: 'take-0000000001',
    reason: 'not_imported',
    erased: 'not_written',
  },
};

describe('the unsent reports file', () => {
  test('keeps reports across a restart, privately, and is gone when none is left', () => {
    const store = fileReportStore(() => file);
    store.save([report]);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fileReportStore(() => file).load()).toEqual([report]);
    store.save([]);
    expect(fs.existsSync(file)).toBe(false);
    expect(store.load()).toEqual([]);
  });

  test('a damaged file or a damaged entry gives nothing, not a crash', () => {
    fs.writeFileSync(file, '{not json');
    expect(fileReportStore(() => file).load()).toEqual([]);
    fs.writeFileSync(file, JSON.stringify({ reports: [{ take_id: 5 }, report, null] }));
    expect(fileReportStore(() => file).load()).toEqual([report]);
  });
});
