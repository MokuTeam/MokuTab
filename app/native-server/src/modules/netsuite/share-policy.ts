/**
 * What of this machine may be offered to teammates through MokuBoard's Team
 * hub: `netsuite.team_share` in `<data dir>/config.json`.
 *
 *   "netsuite": { "team_share": {
 *     "allow": [{ "profile": "work", "account": "1234567" }],
 *     "deny_accounts": ["7654321"] } }
 *
 * Off by default: only an exact (profile, account) pair listed in `allow` is
 * shareable, and no other setting (transparent mode included) adds one. A deny
 * always wins, and so do the module's own `deny_accounts`, `allow_accounts`
 * and `profiles`.
 *
 * Unlike the module policy (config.ts), this one fails closed: it is read anew
 * each time, and a file or section that cannot be understood shares nothing,
 * so an entry somebody tried to remove or deny is never kept from an older read.
 *
 * It is an opt-in, not a boundary against this machine's own user: any process
 * of that user can edit the file or run the CLI.
 */

import * as fs from 'fs';
import * as path from 'path';
import { configFile } from '../../data-dir';
import { isProfileAllowed } from '../../server/profile-policy';
import { withConfigLock, writeConfigAtomic } from '../../config-file-io';
import { normalizeAccountOrHost } from './account';

export interface SharePair {
  profile: string;
  account: string;
}

export interface SharePolicy {
  allow: SharePair[];
  /** `team_share.deny_accounts`. */
  denyAccounts: string[];
  /** The module's own limits, which also bound sharing. */
  moduleDenyAccounts: string[];
  moduleAllowAccounts: string[] | null;
  moduleProfiles: string[] | null;
  /** Why nothing is shared, when the config cannot be understood. */
  problem: string | null;
}

export type ShareRefusal =
  | 'config_invalid'
  | 'not_an_account'
  | 'account_denied'
  | 'account_excluded'
  | 'profile_excluded'
  | 'not_opted_in';

export type ShareDecision = { allowed: true } | { allowed: false; reason: ShareRefusal };

export type ShareChange =
  | { action: 'allow' | 'revoke'; profile: string; account: string }
  | { action: 'deny' | 'undeny'; account: string };

type Doc = Record<string, unknown>;

class BadConfig extends Error {}

function isRecord(value: unknown): value is Doc {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** The whole file as an object; {} when there is none. */
function readDoc(file: string): Doc {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err: any) {
    if (err?.code === 'ENOENT') return {};
    throw new BadConfig(`could not read ${file} (${err?.code || err?.message})`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
  } catch {
    throw new BadConfig(`${file} is not valid JSON`);
  }
  if (!isRecord(parsed)) throw new BadConfig(`${file} is not a JSON object`);
  return parsed;
}

function objectAt(parent: Doc, key: string, label: string): Doc {
  const value = parent[key];
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) throw new BadConfig(`${label} must be a JSON object`);
  return value;
}

function accountOf(input: unknown, label: string): string {
  const normalized = normalizeAccountOrHost(input);
  if (!normalized) throw new BadConfig(`${label} holds something that is not an account id`);
  return normalized.account;
}

function listAt(parent: Doc, key: string, label: string): unknown[] | null {
  const value = parent[key];
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) throw new BadConfig(`${label} must be an array`);
  return value;
}

function profileOf(input: unknown, label: string): string {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new BadConfig(`${label} holds something that is not a profile name`);
  }
  return input.trim();
}

function parse(doc: Doc): Omit<SharePolicy, 'problem'> {
  const netsuite = objectAt(doc, 'netsuite', 'netsuite');
  const share = objectAt(netsuite, 'team_share', 'netsuite.team_share');
  // A misspelled key ("deny_account") must not be read as "no deny list".
  const unknown = Object.keys(share).filter((key) => key !== 'allow' && key !== 'deny_accounts');
  if (unknown.length > 0) {
    throw new BadConfig(`netsuite.team_share has an unknown key: ${unknown.join(', ')}`);
  }

  const allow = (listAt(share, 'allow', 'netsuite.team_share.allow') ?? []).map((entry) => {
    const label = 'netsuite.team_share.allow';
    if (!isRecord(entry)) throw new BadConfig(`${label} entries must be {profile, account}`);
    // An extra key ("enabled": false) must not be read as "still shared".
    const extra = Object.keys(entry).filter((key) => key !== 'profile' && key !== 'account');
    if (extra.length > 0) {
      throw new BadConfig(`${label} entries have an unknown key: ${extra.join(', ')}`);
    }
    return { profile: profileOf(entry.profile, label), account: accountOf(entry.account, label) };
  });
  const accounts = (parent: Doc, key: string, label: string) =>
    listAt(parent, key, label)?.map((item) => accountOf(item, label)) ?? null;

  return {
    allow,
    denyAccounts:
      accounts(share, 'deny_accounts', 'netsuite.team_share.deny_accounts') ?? ([] as string[]),
    moduleDenyAccounts: accounts(netsuite, 'deny_accounts', 'netsuite.deny_accounts') ?? [],
    moduleAllowAccounts: accounts(netsuite, 'allow_accounts', 'netsuite.allow_accounts'),
    moduleProfiles:
      listAt(netsuite, 'profiles', 'netsuite.profiles')?.map((item) =>
        profileOf(item, 'netsuite.profiles'),
      ) ?? null,
  };
}

export function readSharePolicy(file: string = configFile()): SharePolicy {
  try {
    return { ...parse(readDoc(file)), problem: null };
  } catch (err) {
    if (!(err instanceof BadConfig)) throw err;
    return {
      allow: [],
      denyAccounts: [],
      moduleDenyAccounts: [],
      moduleAllowAccounts: null,
      moduleProfiles: null,
      problem: err.message,
    };
  }
}

/** Whether the session of `account` in `profile` may be offered to teammates. */
export function shareDecision(
  policy: SharePolicy,
  profile: string,
  account: unknown,
): ShareDecision {
  const no = (reason: ShareRefusal): ShareDecision => ({ allowed: false, reason });
  if (policy.problem !== null) return no('config_invalid');
  const id = normalizeAccountOrHost(account)?.account;
  if (!id) return no('not_an_account');
  if (policy.denyAccounts.includes(id) || policy.moduleDenyAccounts.includes(id)) {
    return no('account_denied');
  }
  if (policy.moduleAllowAccounts !== null && !policy.moduleAllowAccounts.includes(id)) {
    return no('account_excluded');
  }
  if (policy.moduleProfiles !== null && !policy.moduleProfiles.includes(profile)) {
    return no('profile_excluded');
  }
  // A profile outside MOKUTAB_AGENT_PROFILES is not reached by anything the bridge starts on
  // its own, so it cannot be shared from either (its jobs would be refused one by one).
  if (!isProfileAllowed(profile)) return no('profile_excluded');
  return policy.allow.some((pair) => pair.profile === profile && pair.account === id)
    ? { allowed: true }
    : no('not_opted_in');
}

/**
 * Apply one change to `netsuite.team_share` and write the file, keeping every
 * other key. A file that cannot be understood is left untouched and the change
 * throws: rewriting it could drop a deny somebody wrote by hand.
 */
export function changeSharePolicy(change: ShareChange, file: string = configFile()): SharePolicy {
  // One writer at a time: a popup toggle must not bring the old section back and lose a deny.
  return withConfigLock(file, () => applyShareChange(change, file));
}

function applyShareChange(change: ShareChange, file: string): SharePolicy {
  const doc = readDoc(file);
  const current = parse(doc);
  const account = accountOf(change.account, 'the account argument');
  let { allow, denyAccounts } = current;

  if (change.action === 'allow' || change.action === 'revoke') {
    const profile = profileOf(change.profile, 'the profile argument');
    const others = allow.filter((p) => p.profile !== profile || p.account !== account);
    if (change.action === 'allow') {
      const decision = shareDecision(
        { ...current, allow: [{ profile, account }], problem: null },
        profile,
        account,
      );
      if (!decision.allowed) {
        throw new Error(
          `${account} in profile "${profile}" cannot be shared: ${decision.reason}. ` +
            'Remove that limit first.',
        );
      }
      allow = [...others, { profile, account }];
    } else {
      if (others.length === allow.length) {
        throw new Error(`${account} in profile "${profile}" is not opted in: nothing to revoke`);
      }
      allow = others;
    }
  } else if (change.action === 'deny') {
    denyAccounts = [...new Set([...denyAccounts, account])];
    // Lifting the deny later must not bring an old opt-in back.
    allow = allow.filter((p) => p.account !== account);
  } else {
    if (!denyAccounts.includes(account)) {
      throw new Error(`${account} is not in the deny list: nothing to remove`);
    }
    denyAccounts = denyAccounts.filter((id) => id !== account);
  }

  const netsuite = objectAt(doc, 'netsuite', 'netsuite');
  doc.netsuite = { ...netsuite, team_share: { allow, deny_accounts: denyAccounts } };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeConfigAtomic(file, JSON.stringify(doc, null, 2) + '\n');
  return { ...current, allow, denyAccounts, problem: null };
}
