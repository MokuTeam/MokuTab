import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runNsShare } from './share-cli';
import { changeSharePolicy, readSharePolicy, shareDecision } from './share-policy';

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-share-'));
  file = path.join(dir, 'config.json');
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const write = (doc: unknown) =>
  fs.writeFileSync(file, typeof doc === 'string' ? doc : JSON.stringify(doc));
const decide = (profile: string, account: unknown) =>
  shareDecision(readSharePolicy(file), profile, account);
const opted = [{ profile: 'work', account: '1234567' }];

describe('team share policy', () => {
  test('nothing is shareable without an opt-in, whatever transparent mode says', () => {
    expect(decide('work', '1234567')).toEqual({ allowed: false, reason: 'not_opted_in' });
    write({ netsuite: { transparent_default: true, allow_accounts: ['1234567'] } });
    expect(decide('work', '1234567')).toEqual({ allowed: false, reason: 'not_opted_in' });
  });

  test('an opt-in covers exactly its profile and account', () => {
    write({ netsuite: { team_share: { allow: opted } } });
    expect(decide('work', '1234567')).toEqual({ allowed: true });
    expect(decide('work', '1234567.app.netsuite.com')).toEqual({ allowed: true });
    expect(decide('other', '1234567')).toEqual({ allowed: false, reason: 'not_opted_in' });
    expect(decide('work', '1234567_SB1')).toEqual({ allowed: false, reason: 'not_opted_in' });
    expect(decide('work', 'nonsense')).toEqual({ allowed: false, reason: 'not_an_account' });
  });

  test.each([
    ['team_share.deny_accounts', { team_share: { allow: opted, deny_accounts: ['1234567'] } }],
    ['deny_accounts', { team_share: { allow: opted }, deny_accounts: ['1234567'] }],
  ])('a deny in %s wins over the opt-in', (_label, netsuite) => {
    write({ netsuite });
    expect(decide('work', '1234567')).toEqual({ allowed: false, reason: 'account_denied' });
  });

  test('the module account and profile limits bound sharing too', () => {
    write({ netsuite: { team_share: { allow: opted }, allow_accounts: ['7654321'] } });
    expect(decide('work', '1234567')).toEqual({ allowed: false, reason: 'account_excluded' });
    write({ netsuite: { team_share: { allow: opted }, profiles: ['other'] } });
    expect(decide('work', '1234567')).toEqual({ allowed: false, reason: 'profile_excluded' });
  });

  test.each([
    ['broken JSON', '{"netsuite":'],
    ['a non-object file', '[]'],
    ['a non-object section', { netsuite: { team_share: [] } }],
    ['a misspelled key', { netsuite: { team_share: { allow: opted, deny_account: ['1'] } } }],
    ['a bad deny entry', { netsuite: { team_share: { allow: opted, deny_accounts: ['x y'] } } }],
    ['a bad module deny', { netsuite: { team_share: { allow: opted }, deny_accounts: '1' } }],
    ['a bad allow entry', { netsuite: { team_share: { allow: [...opted, { profile: '' }] } } }],
  ])('shares nothing with %s, also after a good read', (_label, doc) => {
    write({ netsuite: { team_share: { allow: opted } } });
    expect(decide('work', '1234567').allowed).toBe(true);
    write(doc);
    expect(decide('work', '1234567')).toEqual({ allowed: false, reason: 'config_invalid' });
  });

  test('profile names are free text', () => {
    for (const profile of ['Работа 日本', '__proto__', 'constructor']) {
      changeSharePolicy({ action: 'allow', profile, account: '1234567' }, file);
      expect(decide(profile, '1234567')).toEqual({ allowed: true });
    }
    expect(decide('toString', '1234567').allowed).toBe(false);
  });

  test('changes keep the other settings; allow and revoke touch one pair', () => {
    write({ modules: { netsuite: true }, netsuite: { transparent_default: false } });
    changeSharePolicy({ action: 'allow', profile: 'work', account: '1234567' }, file);
    changeSharePolicy({ action: 'allow', profile: 'work', account: '1234567' }, file);
    changeSharePolicy({ action: 'allow', profile: 'other', account: '1234567' }, file);
    changeSharePolicy({ action: 'revoke', profile: 'work', account: '1234567' }, file);
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(doc.modules).toEqual({ netsuite: true });
    expect(doc.netsuite.transparent_default).toBe(false);
    expect(doc.netsuite.team_share.allow).toEqual([{ profile: 'other', account: '1234567' }]);
  });

  test('a deny drops the opt-ins, and undeny does not bring them back', () => {
    changeSharePolicy({ action: 'allow', profile: 'work', account: '1234567' }, file);
    changeSharePolicy({ action: 'deny', account: '1234567' }, file);
    expect(() =>
      changeSharePolicy({ action: 'allow', profile: 'work', account: '1234567' }, file),
    ).toThrow(/account_denied/);
    changeSharePolicy({ action: 'undeny', account: '1234567' }, file);
    expect(decide('work', '1234567')).toEqual({ allowed: false, reason: 'not_opted_in' });
  });

  test('a file that cannot be understood is left untouched', () => {
    write('{"netsuite":');
    expect(() => changeSharePolicy({ action: 'deny', account: '1234567' }, file)).toThrow(
      /not valid JSON/,
    );
    expect(fs.readFileSync(file, 'utf8')).toBe('{"netsuite":');
  });
});

describe('mokutab-bridge ns-share', () => {
  const run = (action?: string, account?: string, profile?: string) => {
    const lines: string[] = [];
    const push = (line: string) => lines.push(line);
    const code = runNsShare({ action, account, profile, file, out: push, err: push });
    return { code, text: lines.join('\n') };
  };

  test('shows an empty policy, then an opt-in', () => {
    expect(run()).toMatchObject({ code: 0, text: expect.stringContaining('Nothing is opted in') });
    expect(run('allow', '1234567', 'work').code).toBe(0);
    expect(run('show').text).toMatch(/1234567 {2}profile "work" {2}shareable/);
  });

  test('refuses a missing argument or an unknown action without writing', () => {
    expect(run('allow', '1234567').code).toBe(1);
    expect(run('deny').code).toBe(1);
    expect(run('share', '1234567', 'work').code).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
  });

  test('exits 1 and says why when nothing can be shared', () => {
    write('{');
    expect(run()).toMatchObject({ code: 1, text: expect.stringContaining('not valid JSON') });
  });
});
