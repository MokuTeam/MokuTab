import { afterEach, describe, expect, test } from '@jest/globals';
import * as path from 'path';
import {
  VaultError,
  bitwardenVault,
  bwAppDataDir,
  parseSessionFile,
  pageMatchesVaultUris,
  scrubSecrets,
  type VaultHost,
} from './fn-vault';

const ITEM = 'e3e8fa54-5d0a-492b-9c60-b40101865fbf';

describe('pageMatchesVaultUris', () => {
  const page = 'https://4699211.app.netsuite.com/app/login/secure/enterpriselogin.nl?c=4699211';

  test('the default match is the base domain', () => {
    expect(pageMatchesVaultUris(page, [{ uri: 'https://system.netsuite.com', match: null }])).toBe(
      true,
    );
    expect(pageMatchesVaultUris(page, [{ uri: 'netsuite.com', match: 0 }])).toBe(true);
    expect(
      pageMatchesVaultUris(page, [{ uri: 'https://netsuite.com.evil.example', match: null }]),
    ).toBe(false);
    expect(
      pageMatchesVaultUris('https://evil.example/netsuite.com', [
        { uri: 'netsuite.com', match: null },
      ]),
    ).toBe(false);
  });

  test('host, starts-with and exact follow Bitwarden; regex and never do not match', () => {
    expect(pageMatchesVaultUris(page, [{ uri: 'https://system.netsuite.com', match: 1 }])).toBe(
      false,
    );
    expect(
      pageMatchesVaultUris(page, [{ uri: 'https://4699211.app.netsuite.com', match: 1 }]),
    ).toBe(true);
    expect(
      pageMatchesVaultUris(page, [{ uri: 'https://4699211.app.netsuite.com/app/', match: 2 }]),
    ).toBe(true);
    expect(pageMatchesVaultUris(page, [{ uri: page, match: 3 }])).toBe(true);
    expect(pageMatchesVaultUris(page, [{ uri: '.*', match: 4 }])).toBe(false);
    expect(pageMatchesVaultUris(page, [{ uri: 'https://system.netsuite.com', match: 5 }])).toBe(
      false,
    );
  });
});

describe('pageMatchesVaultUris edges', () => {
  test('https pages only, prefixes end at a boundary, app URIs never match', () => {
    const uris = [{ uri: 'https://login.example.com', match: 2 }];
    expect(pageMatchesVaultUris('https://login.example.com/form', uris)).toBe(true);
    expect(pageMatchesVaultUris('https://login.example.com.evil.net/', uris)).toBe(false);
    expect(pageMatchesVaultUris('http://login.example.com/form', uris)).toBe(false);
    expect(
      pageMatchesVaultUris('https://app.example.com/', [
        { uri: 'androidapp://com.example.app', match: null },
      ]),
    ).toBe(false);
  });

  test('an item is named by its id, never by a search word', async () => {
    const vault = bitwardenVault(async () => ({ stdout: 'x', stderr: '' }));
    await expect(vault.get('Alafair', 'password')).rejects.toThrow(/by its id/);
  });
});

describe('scrubSecrets', () => {
  test('a numeric secret is scrubbed from strings without breaking numbers', () => {
    expect(scrubSecrets({ ms: 1234, note: 'pin 1234 typed', list: ['1234'] }, ['1234'])).toEqual({
      ms: 1234,
      note: 'pin <vault value> typed',
      list: ['<vault value>'],
    });
  });

  test('replaces every occurrence case-insensitively, escapes regex chars, and keeps 4-char minimum', () => {
    const value = {
      a: 'pass "q1w2e3"',
      b: ['PASS "Q1W2E3" again'],
      c: 'p$ss[1].* typed and Rex left',
      d: 1,
    };
    expect(scrubSecrets(value, ['pass "q1w2e3"', 'P$SS[1].*', 'Rex'])).toEqual({
      a: '<vault value>',
      b: ['<vault value> again'],
      c: '<vault value> typed and Rex left',
      d: 1,
    });
    expect(scrubSecrets('x', [])).toBe('x');
  });
});

describe('bitwardenVault', () => {
  const saved = process.env.BW_SESSION;
  afterEach(() => {
    if (saved === undefined) delete process.env.BW_SESSION;
    else process.env.BW_SESSION = saved;
  });

  test('passes the session through the environment and keeps only URIs of an item', async () => {
    process.env.BW_SESSION = 'session-key';
    const calls: Array<{ args: string[]; session?: string }> = [];
    const vault = bitwardenVault(async (file, args, env) => {
      if (file === 'reg') throw new Error('not set');
      calls.push({ args, session: env.BW_SESSION });
      if (args[1] === 'item') {
        return {
          stdout: JSON.stringify({
            login: {
              password: 'hunter22',
              uris: [{ uri: 'https://system.netsuite.com', match: null }],
            },
          }),
          stderr: '',
        };
      }
      return { stdout: 'hunter22\n', stderr: '' };
    });
    expect(await vault.uris(ITEM)).toEqual([{ uri: 'https://system.netsuite.com', match: null }]);
    expect(await vault.get(ITEM, 'password')).toBe('hunter22');
    expect(calls.map((c) => c.args)).toEqual([
      ['get', 'item', ITEM, '--nointeraction'],
      ['get', 'password', ITEM, '--nointeraction'],
    ]);
    expect(calls.every((c) => c.session === 'session-key' && !c.args.includes('session-key'))).toBe(
      true,
    );
  });

  // The registry lookup exists on Windows only.
  (process.platform === 'win32' ? test : test.skip)(
    'the user environment wins over a stale key this process inherited',
    async () => {
      process.env.BW_SESSION = 'stale-key';
      const tried: string[] = [];
      const vault = bitwardenVault(async (file, _args, env) => {
        if (file === 'reg') {
          return { stdout: '\r\n    BW_SESSION    REG_SZ    fresh-key\r\n', stderr: '' };
        }
        tried.push(String(env.BW_SESSION));
        if (env.BW_SESSION !== 'fresh-key') {
          const err: any = new Error('exit 1');
          err.stderr = 'Vault is locked.';
          throw err;
        }
        return { stdout: 'value\n', stderr: '' };
      });
      expect(await vault.get(ITEM, 'password')).toBe('value');
      expect(tried).toEqual(['fresh-key']);
    },
  );

  test('a locked vault is a clear error that never quotes stdout', async () => {
    process.env.BW_SESSION = 'session-key';
    const vault = bitwardenVault(async () => {
      const err: any = new Error('exit 1');
      err.stderr = 'Vault is locked.';
      err.stdout = 'hunter22';
      throw err;
    });
    await expect(vault.get(ITEM, 'password')).rejects.toThrow(VaultError);
    await expect(vault.get(ITEM, 'password')).rejects.toThrow(/locked/);
  });
});

describe('session file', () => {
  test('parseSessionFile reads env-file lines and a bare key', () => {
    expect(parseSessionFile('# bw\nexport BW_SESSION="abc=="\n')).toBe('abc==');
    expect(parseSessionFile("BW_SESSION='k1'\r\nOTHER=1\r\n")).toBe('k1');
    expect(parseSessionFile('BW_SESSION=plain\n')).toBe('plain');
    expect(parseSessionFile('barekey==\n')).toBe('barekey==');
    expect(parseSessionFile('OTHER=1\n')).toBeNull();
    expect(parseSessionFile('BW_SESSION=\n')).toBeNull();
    expect(parseSessionFile('')).toBeNull();
  });

  test('the file is re-read on every call and wins over the process environment', async () => {
    let fileText = 'export BW_SESSION="first"\n';
    const used: string[] = [];
    const vault = bitwardenVault(
      async (_file, _args, env) => {
        used.push(String(env.BW_SESSION));
        return { stdout: 'v\n', stderr: '' };
      },
      {
        platform: 'linux',
        env: { MOKUTAB_BW_SESSION_FILE: '/run/bw/session.env', BW_SESSION: 'inherited' },
        readFile: (f) => {
          expect(f).toBe('/run/bw/session.env');
          return fileText;
        },
        exists: () => false,
      },
    );
    await vault.get(ITEM, 'password');
    fileText = 'BW_SESSION=second\n';
    await vault.get(ITEM, 'password');
    expect(used).toEqual(['first', 'second']);
  });

  test('a stale file key falls back to BW_SESSION; a missing file is not an error', async () => {
    const used: string[] = [];
    const vault = bitwardenVault(
      async (_file, _args, env) => {
        used.push(String(env.BW_SESSION));
        if (env.BW_SESSION !== 'good') {
          const err: any = new Error('exit 1');
          err.stderr = 'Vault is locked.';
          throw err;
        }
        return { stdout: 'v\n', stderr: '' };
      },
      {
        platform: 'linux',
        env: { MOKUTAB_BW_SESSION_FILE: '/x', BW_SESSION: 'good' },
        readFile: () => 'BW_SESSION=stale',
        exists: () => false,
      },
    );
    expect(await vault.get(ITEM, 'password')).toBe('v');
    expect(used).toEqual(['stale', 'good']);

    const noFile = bitwardenVault(async () => ({ stdout: 'v\n', stderr: '' }), {
      platform: 'linux',
      env: { MOKUTAB_BW_SESSION_FILE: '/x' },
      readFile: () => {
        throw new Error('ENOENT');
      },
      exists: () => false,
    });
    await expect(noFile.get(ITEM, 'password')).rejects.toThrow(/\/x \(MOKUTAB_BW_SESSION_FILE\)/);
  });
});

describe('bwAppDataDir', () => {
  const home = '/home/agent';
  const usual = path.join(home, '.config', 'Bitwarden CLI');
  const xdg = '/home/agent/browser/bsd/config';
  const LOGGED_IN = JSON.stringify({
    stateVersion: 85,
    user_abc_token_accessToken: 'x',
    global_account_activeAccountId: 'abc',
  });
  const STUB = JSON.stringify({ stateVersion: 85 });
  const host = (
    env: NodeJS.ProcessEnv,
    files: Record<string, string>,
    platform: NodeJS.Platform = 'linux',
  ): VaultHost => ({
    env,
    platform,
    home,
    readFile: (f) => {
      if (!(f in files)) throw new Error('ENOENT');
      return files[f];
    },
    exists: (f) => f in files,
  });
  const at = (dir: string) => path.join(dir, 'data.json');

  test('a per-profile XDG_CONFIG_HOME without a bw login points bw back at ~/.config', () => {
    const env = { XDG_CONFIG_HOME: xdg };
    expect(bwAppDataDir(host(env, { [at(usual)]: LOGGED_IN }))).toBe(usual);
    // bw leaves a stub data.json behind after a failed run: still no login there.
    expect(
      bwAppDataDir(
        host(env, { [at(path.join(xdg, 'Bitwarden CLI'))]: STUB, [at(usual)]: LOGGED_IN }),
      ),
    ).toBe(usual);
  });

  test('leaves bw alone when its XDG dir has a login, nothing has one, or it is not Linux', () => {
    const env = { XDG_CONFIG_HOME: xdg };
    expect(
      bwAppDataDir(
        host(env, { [at(path.join(xdg, 'Bitwarden CLI'))]: LOGGED_IN, [at(usual)]: LOGGED_IN }),
      ),
    ).toBeUndefined();
    expect(bwAppDataDir(host(env, {}))).toBeUndefined();
    expect(bwAppDataDir(host(env, { [at(usual)]: STUB }))).toBeUndefined();
    expect(bwAppDataDir(host(env, { [at(usual)]: 'not json' }))).toBeUndefined();
    expect(bwAppDataDir(host(env, { [at(usual)]: LOGGED_IN }, 'win32'))).toBeUndefined();
    expect(bwAppDataDir(host({}, { [at(usual)]: LOGGED_IN }))).toBeUndefined();
    expect(
      bwAppDataDir(host({ ...env, BITWARDENCLI_APPDATA_DIR: '/set' }, { [at(usual)]: LOGGED_IN })),
    ).toBeUndefined();
  });

  test('MOKUTAB_BW_APPDATA wins and reaches bw', async () => {
    expect(bwAppDataDir(host({ MOKUTAB_BW_APPDATA: '/data/bw' }, {}, 'win32'))).toBe('/data/bw');
    let seen: string | undefined;
    const vault = bitwardenVault(
      async (_f, _a, env) => {
        seen = env.BITWARDENCLI_APPDATA_DIR;
        return { stdout: 'v\n', stderr: '' };
      },
      {
        platform: 'linux',
        env: { MOKUTAB_BW_APPDATA: '/data/bw', BW_SESSION: 'k' },
        exists: () => false,
      },
    );
    await vault.get(ITEM, 'password');
    expect(seen).toBe('/data/bw');
  });
});

describe('session key order and secrecy', () => {
  test('Windows: registry, then the session file, then BW_SESSION', async () => {
    const tried: string[] = [];
    const vault = bitwardenVault(
      async (file, _args, env) => {
        if (file === 'reg')
          return { stdout: '\r\n    BW_SESSION    REG_SZ    reg-key\r\n', stderr: '' };
        tried.push(String(env.BW_SESSION));
        const err: any = new Error('exit 1');
        err.stderr = 'Vault is locked.';
        throw err;
      },
      {
        platform: 'win32',
        env: { MOKUTAB_BW_SESSION_FILE: 'C:/bw/session.env', BW_SESSION: 'env-key' },
        readFile: () => 'BW_SESSION=file-key',
        exists: () => false,
      },
    );
    await expect(vault.get(ITEM, 'password')).rejects.toThrow(/locked/);
    expect(tried).toEqual(['reg-key', 'file-key', 'env-key']);
  });

  test('no error message ever carries a session key', async () => {
    const KEY = 'SessKey0123456789abcdef==';
    const failWith = (stderr: string) =>
      bitwardenVault(
        async () => {
          const err: any = new Error('exit 1');
          err.stderr = stderr;
          err.stdout = KEY;
          throw err;
        },
        {
          platform: 'linux',
          env: { MOKUTAB_BW_SESSION_FILE: '/f' },
          readFile: () => `BW_SESSION=${KEY}`,
          exists: () => false,
        },
      );
    for (const stderr of ['Vault is locked.', 'Not found.', 'Something odd happened', '']) {
      const err = await failWith(stderr)
        .get(ITEM, 'password')
        .catch((e) => e);
      expect(err).toBeInstanceOf(VaultError);
      expect(String(err.message)).not.toContain(KEY);
    }
    const none = await bitwardenVault(async () => ({ stdout: '', stderr: '' }), {
      platform: 'linux',
      env: { MOKUTAB_BW_SESSION_FILE: '/f' },
      readFile: () => 'BW_SESSION=',
      exists: () => false,
    })
      .get(ITEM, 'password')
      .catch((e) => e);
    expect(String(none.message)).toMatch(/no Bitwarden session/);
  });

  test('the last BW_SESSION line of a file wins', () => {
    expect(parseSessionFile('BW_SESSION=old\nexport BW_SESSION="new"\n')).toBe('new');
  });
});

describe('hasTotp', () => {
  test('tells whether the item has a TOTP and never returns the secret', async () => {
    const SEED = 'JBSWY3DPEHPK3PXP';
    for (const [totp, expected] of [
      [SEED, true],
      ['', false],
      [null, false],
    ] as const) {
      const vault = bitwardenVault(
        async () => ({
          stdout: JSON.stringify({ login: { username: 'u', password: 'p', totp } }),
          stderr: '',
        }),
        { platform: 'linux', env: { BW_SESSION: 'k' }, exists: () => false },
      );
      const has = await vault.hasTotp!(ITEM);
      expect(has).toBe(expected);
      expect(JSON.stringify(has)).not.toContain(SEED);
    }
  });
});

describe('getCustom', () => {
  const SECRET_ANSWER = 'rex-placeholder';
  const OTHER_SECRET = 'other-answer-placeholder';
  const LOGIN_PASSWORD = 'login-pw-placeholder';

  function makeVault(fields: unknown[]) {
    return bitwardenVault(
      async () => ({
        stdout: JSON.stringify({
          login: { username: 'user@example.com', password: LOGIN_PASSWORD },
          fields,
        }),
        stderr: '',
      }),
      { platform: 'linux', env: { BW_SESSION: 'k' }, exists: () => false },
    );
  }

  test('matches exact text (type 0) and hidden (type 1) custom fields', async () => {
    const textVault = makeVault([
      { name: "What was your first pet's name?", value: SECRET_ANSWER, type: 0 },
      { name: 'Another question?', value: OTHER_SECRET, type: 1 },
    ]);
    expect(await textVault.getCustom(ITEM, "What was your first pet's name?")).toBe(SECRET_ANSWER);
    expect(await textVault.getCustom(ITEM, 'Another question?')).toBe(OTHER_SECRET);
  });

  test('normalizes case, whitespace, curly quotes/apostrophes, NFKC, and trailing punctuation', async () => {
    const vault = makeVault([
      {
        name: '  What\u00A0was\u2003your  \u201Cfirst\u201D  pet\u2019s  name \uFF1F  ',
        value: SECRET_ANSWER,
        type: 1,
      },
    ]);
    expect(await vault.getCustom(ITEM, 'what was your "first" pet\'s name?')).toBe(SECRET_ANSWER);
    expect(await vault.getCustom(ITEM, 'WHAT WAS YOUR "FIRST" PET\'S NAME.:')).toBe(SECRET_ANSWER);
    expect(await vault.getCustom(ITEM, 'What was your "first" pet\'s name')).toBe(SECRET_ANSWER);
  });

  test('ignores boolean (type 2) and linked (type 3) fields', async () => {
    const onlyNonText = makeVault([
      { name: "What was your first pet's name?", value: 'true', type: 2 },
      { name: "What was your first pet's name?", value: 'username', type: 3 },
    ]);
    const err = await onlyNonText
      .getCustom(ITEM, "What was your first pet's name?")
      .catch((e) => e);
    expect(err).toBeInstanceOf(VaultError);
    expect(err.message).toMatch(/no custom field for this question/);
    expect(err.message).not.toContain('true');
    expect(err.message).not.toContain('username');

    const withOneText = makeVault([
      { name: "What was your first pet's name?", value: 'true', type: 2 },
      { name: "What was your first pet's name?", value: 'username', type: 3 },
      { name: "What was your first pet's name?", value: SECRET_ANSWER, type: 0 },
    ]);
    expect(await withOneText.getCustom(ITEM, "What was your first pet's name?")).toBe(
      SECRET_ANSWER,
    );
  });

  test('throws VaultError with no field values on no match, multiple matches, or empty value', async () => {
    const noMatch = makeVault([{ name: 'Unrelated question?', value: OTHER_SECRET, type: 0 }]);
    const errNone = await noMatch
      .getCustom(ITEM, "What was your first pet's name?")
      .catch((e) => e);
    expect(errNone).toBeInstanceOf(VaultError);
    expect(errNone.message).toMatch(/no custom field clearly matches this question/);
    expect(errNone.message).not.toContain('Unrelated question?');
    expect(errNone.message).not.toContain(OTHER_SECRET);
    expect(errNone.message).not.toContain(LOGIN_PASSWORD);

    const twoMatches = makeVault([
      { name: "What was your first pet's name?", value: SECRET_ANSWER, type: 0 },
      { name: 'what was your first pet\u2019s name', value: OTHER_SECRET, type: 1 },
    ]);
    const errTwo = await twoMatches
      .getCustom(ITEM, "What was your first pet's name?")
      .catch((e) => e);
    expect(errTwo).toBeInstanceOf(VaultError);
    expect(errTwo.message).toMatch(/several custom fields of the vault item match this question/);
    expect(errTwo.message).not.toContain(SECRET_ANSWER);
    expect(errTwo.message).not.toContain(OTHER_SECRET);
    expect(errTwo.message).not.toContain(LOGIN_PASSWORD);

    for (const emptyVal of ['', '   ', null]) {
      const emptyVault = makeVault([
        { name: "What was your first pet's name?", value: emptyVal, type: 0 },
      ]);
      const errEmpty = await emptyVault
        .getCustom(ITEM, "What was your first pet's name?")
        .catch((e) => e);
      expect(errEmpty).toBeInstanceOf(VaultError);
      expect(errEmpty.message).toMatch(/no value/);
      expect(errEmpty.message).not.toContain(LOGIN_PASSWORD);
    }
  });

  test('requires a UUID item id', async () => {
    const vault = makeVault([]);
    await expect(vault.getCustom('not-a-uuid', 'Question?')).rejects.toThrow(/by its id/);
  });

  test('handles missing or null fields on an item cleanly', async () => {
    for (const item of [
      { login: { username: 'user@example.com', password: LOGIN_PASSWORD } },
      { login: { username: 'user@example.com', password: LOGIN_PASSWORD }, fields: null },
    ]) {
      const vault = bitwardenVault(async () => ({ stdout: JSON.stringify(item), stderr: '' }), {
        platform: 'linux',
        env: { BW_SESSION: 'k' },
        exists: () => false,
      });
      const err = await vault.getCustom(ITEM, "What was your first pet's name?").catch((e) => e);
      expect(err).toBeInstanceOf(VaultError);
      expect(err.message).toMatch(/no custom field for this question/);
      expect(err.message).not.toContain(LOGIN_PASSWORD);
    }
  });

  test('word-overlap tier matches paraphrased fields and rejects ambiguous or weak matches', async () => {
    const paraphrased = makeVault([
      { name: 'City you met spouse or significant other', value: 'met-city-placeholder', type: 0 },
      { name: 'Childhood best friend', value: 'friend-placeholder', type: 1 },
      { name: 'First car make and model', value: 'car-placeholder', type: 0 },
      {
        name: 'College you applied to but did not attend',
        value: 'college-placeholder',
        type: 1,
      },
    ]);

    expect(
      await paraphrased.getCustom(ITEM, 'In what city did you meet your spouse/significant other?'),
    ).toBe('met-city-placeholder');
    expect(await paraphrased.getCustom(ITEM, "Who was your childhood best friend's name?")).toBe(
      'friend-placeholder',
    );
    expect(
      await paraphrased.getCustom(ITEM, 'What was the make and model of your first car?'),
    ).toBe('car-placeholder');
    expect(
      await paraphrased.getCustom(ITEM, "What college did you apply to but didn't attend?"),
    ).toBe('college-placeholder');

    // A single shared word across a multi-word field fails (score 1/5 = 0.2 < 0.6).
    const weakErr = await paraphrased
      .getCustom(ITEM, 'What city has the biggest park?')
      .catch((e) => e);
    expect(weakErr).toBeInstanceOf(VaultError);
    expect(weakErr.message).toMatch(/no custom field clearly matches this question/);
    expect(weakErr.message).not.toContain('City');
    expect(weakErr.message).not.toContain('met-city-placeholder');
    expect(weakErr.message).not.toContain(LOGIN_PASSWORD);

    // Symmetric denominator rejects overly short fields and close runners-up (including second === best / 2).
    const shortFields = makeVault([
      { name: 'City', value: 'city-short-placeholder', type: 0 },
      { name: 'Your city of birth', value: 'birth-city-placeholder', type: 1 },
      { name: 'Pet', value: 'pet-short-placeholder', type: 0 },
      { name: 'First car', value: 'car-short-placeholder', type: 1 },
    ]);
    for (const q of [
      'In what city were you born?',
      'In which city of birth did you live?',
      "What was your first pet's name?",
      'What was the make and model of your first car?',
    ]) {
      const err = await shortFields.getCustom(ITEM, q).catch((e) => e);
      expect(err).toBeInstanceOf(VaultError);
      expect(err.message).toMatch(/no custom field clearly matches this question/);
      expect(err.message).not.toContain('placeholder');
      expect(err.message).not.toContain(LOGIN_PASSWORD);
    }

    // Mother / Mother's birthplace fail "What is your mother's maiden name?".
    const motherFields = makeVault([
      { name: 'Mother', value: 'mother-placeholder', type: 0 },
      { name: "Mother's birthplace", value: 'birthplace-placeholder', type: 1 },
      { name: 'Favorite sport', value: 'sport-placeholder', type: 0 },
      { name: 'Elementary school', value: 'school-placeholder', type: 1 },
    ]);
    const motherErr = await motherFields
      .getCustom(ITEM, "What is your mother's maiden name?")
      .catch((e) => e);
    expect(motherErr).toBeInstanceOf(VaultError);
    expect(motherErr.message).toMatch(/no custom field clearly matches this question/);
    expect(motherErr.message).not.toContain('Mother');
    expect(motherErr.message).not.toContain('mother-placeholder');
    expect(motherErr.message).not.toContain('birthplace-placeholder');

    // Two fields matching equally fail, exposing neither field names nor values.
    const tied = makeVault([
      { name: 'Childhood nickname', value: 'nick-placeholder', type: 0 },
      { name: 'Childhood friend', value: 'pal-placeholder', type: 1 },
      { name: 'First school attended', value: 'school-placeholder', type: 0 },
      { name: 'Birth hospital city', value: 'hospital-placeholder', type: 1 },
    ]);
    const tiedErr = await tied
      .getCustom(ITEM, 'What was your childhood nickname or friend?')
      .catch((e) => e);
    expect(tiedErr).toBeInstanceOf(VaultError);
    expect(tiedErr.message).toMatch(/no custom field clearly matches this question/);
    expect(tiedErr.message).not.toContain('Childhood');
    expect(tiedErr.message).not.toContain('nick-placeholder');
    expect(tiedErr.message).not.toContain('pal-placeholder');
    expect(tiedErr.message).not.toContain(LOGIN_PASSWORD);
  });

  test('word-overlap tier expands n\u2019t, keeps combining marks, prefers exact Tier 1 match, and ignores boolean/linked fields', async () => {
    const vault = makeVault([
      { name: 'Place you would not visit again', value: 'place-placeholder', type: 0 },
      { name: 'Cafe\u0301 you visited first', value: 'cafe-placeholder', type: 1 },
      { name: 'City you grew up in', value: 'city-placeholder', type: 1 },
      { name: 'City you grew up in', value: 'bool-ignored', type: 2 },
      { name: 'City you grew up in', value: 'linked-ignored', type: 3 },
      { name: 'City you grew up in extra', value: 'extra-placeholder', type: 0 },
    ]);
    expect(await vault.getCustom(ITEM, 'What place wouldn\u2019t you visit again?')).toBe(
      'place-placeholder',
    );
    expect(await vault.getCustom(ITEM, 'Which cafe\u0301 did you visit first?')).toBe(
      'cafe-placeholder',
    );
    // Exact Tier 1 match wins even though another field shares all its words.
    expect(await vault.getCustom(ITEM, 'City you grew up in?')).toBe('city-placeholder');
  });

  test('picks NetSuite spouse-city paraphrase out of standard NetSuite security questions', async () => {
    const vault = makeVault([
      { name: 'What was your childhood nickname?', value: 'nick-placeholder', type: 0 },
      { name: 'City you met spouse or significant other', value: 'met-city-placeholder', type: 0 },
      { name: 'College you applied to but did not attend', value: 'college-placeholder', type: 1 },
      { name: 'In what city or town was your first job', value: 'job-city-placeholder', type: 1 },
    ]);
    expect(
      await vault.getCustom(ITEM, 'In what city did you meet your spouse/significant other?'),
    ).toBe('met-city-placeholder');
  });
});
