/**
 * Operator controls for the NetSuite module, read from `<data dir>/config.json`
 * (`"netsuite": { deny_accounts, allow_accounts, profiles, transparent_default }`).
 *
 * Re-checked via a cheap stat on every call so hand edits to config.json take
 * effect without restarting the bridge. A malformed file never crashes or drops
 * an active policy: the last good policy stays in force and the issue is logged
 * once per file signature.
 *
 * Author: Roman Chikalenko
 * Version: 1.0.0
 */

import * as fs from 'fs';
import { configFile } from '../../data-dir';
import { normalizeAccountOrHost } from './account';

export interface NsPolicy {
  denyAccounts: ReadonlySet<string>;
  allowAccounts: ReadonlySet<string> | null;
  profiles: ReadonlySet<string> | null;
  transparentDefault: boolean;
}

export const DEFAULT_NS_POLICY: NsPolicy = {
  denyAccounts: new Set(),
  allowAccounts: null,
  profiles: null,
  transparentDefault: true,
};

export interface NsConfigIo {
  readFile(file: string): string;
  stat(file: string): { mtimeMs: number; size: number };
}

const DEFAULT_IO: NsConfigIo = {
  readFile: (file) => fs.readFileSync(file, 'utf8'),
  stat: (file) => fs.statSync(file),
};

function defaultLog(message: string): void {
  console.error(`[ns-config] ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

type FileSignature = { kind: 'file'; signature: string } | { kind: 'missing' } | { kind: 'error' };

export function isAccountAllowed(policy: NsPolicy, account: unknown): boolean {
  const normalized = normalizeAccountOrHost(account);
  const id =
    normalized?.account ??
    String(account ?? '')
      .trim()
      .toUpperCase();
  if (!id) return policy.allowAccounts === null;
  if (policy.denyAccounts.has(id)) return false;
  if (policy.allowAccounts !== null && !policy.allowAccounts.has(id)) return false;
  return true;
}

export function isProfileAllowed(policy: NsPolicy, profile: string): boolean {
  return policy.profiles === null || policy.profiles.has(profile);
}

export class NsConfigReader {
  private policy: NsPolicy = DEFAULT_NS_POLICY;
  private signature: string | null | undefined = undefined;
  private reportedBad: string | null = null;

  constructor(
    private readonly file: () => string = configFile,
    private readonly log: (message: string) => void = defaultLog,
    private readonly io: NsConfigIo = DEFAULT_IO,
  ) {}

  read(): NsPolicy {
    const file = this.file();
    const stat = this.statFile(file);
    if (stat.kind === 'error') return this.policy;

    const signature = stat.kind === 'missing' ? null : stat.signature;
    if (signature === this.signature) return this.policy;

    if (stat.kind === 'missing') {
      this.policy = DEFAULT_NS_POLICY;
      this.signature = null;
      this.reportedBad = null;
      return this.policy;
    }

    let raw: string;
    try {
      raw = this.io.readFile(file);
    } catch {
      return this.policy;
    }

    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err: any) {
      this.reportOnce(signature, `${file} is not valid JSON (${err?.message || String(err)})`);
      return this.policy;
    }
    if (!isRecord(parsed)) {
      this.reportOnce(signature, `${file} is not a JSON object`);
      return this.policy;
    }

    this.policy = this.parseSection(file, parsed.netsuite);
    this.signature = signature;
    this.reportedBad = null;
    return this.policy;
  }

  private parseSection(file: string, rawSection: unknown): NsPolicy {
    if (rawSection === undefined || rawSection === null) return DEFAULT_NS_POLICY;
    if (!isRecord(rawSection)) {
      this.log(`${file}: netsuite must be a JSON object; using defaults`);
      return DEFAULT_NS_POLICY;
    }

    const denyAccounts =
      this.parseAccounts(file, 'deny_accounts', rawSection.deny_accounts) ?? new Set<string>();
    const allowAccounts =
      rawSection.allow_accounts === undefined || rawSection.allow_accounts === null
        ? null
        : this.parseAccounts(file, 'allow_accounts', rawSection.allow_accounts);
    const profiles =
      rawSection.profiles === undefined || rawSection.profiles === null
        ? null
        : this.parseProfiles(file, rawSection.profiles);

    let transparentDefault = true;
    if (rawSection.transparent_default !== undefined) {
      if (typeof rawSection.transparent_default === 'boolean') {
        transparentDefault = rawSection.transparent_default;
      } else {
        this.log(`${file}: netsuite.transparent_default must be true or false; using true`);
      }
    }

    return { denyAccounts, allowAccounts, profiles, transparentDefault };
  }

  private parseAccounts(file: string, key: string, rawList: unknown): Set<string> | null {
    if (rawList === undefined || rawList === null) return null;
    if (!Array.isArray(rawList)) {
      this.log(`${file}: netsuite.${key} must be an array; ignoring`);
      return null;
    }
    const out = new Set<string>();
    for (const item of rawList) {
      const normalized = normalizeAccountOrHost(item);
      if (normalized) {
        out.add(normalized.account);
      } else {
        this.log(`${file}: ignoring invalid account in netsuite.${key}`);
      }
    }
    return out;
  }

  private parseProfiles(file: string, rawList: unknown): Set<string> | null {
    if (!Array.isArray(rawList)) {
      this.log(`${file}: netsuite.profiles must be an array; ignoring`);
      return null;
    }
    const out = new Set<string>();
    for (const item of rawList) {
      if (typeof item === 'string' && item.trim() !== '') {
        out.add(item.trim());
      } else {
        this.log(`${file}: ignoring invalid profile in netsuite.profiles`);
      }
    }
    return out;
  }

  private statFile(file: string): FileSignature {
    try {
      const stat = this.io.stat(file);
      return { kind: 'file', signature: `${stat.mtimeMs}:${stat.size}` };
    } catch (err: any) {
      return err?.code === 'ENOENT' ? { kind: 'missing' } : { kind: 'error' };
    }
  }

  private reportOnce(signature: string | null, message: string): void {
    if (this.reportedBad !== signature) {
      this.reportedBad = signature;
      this.log(`${message}; keeping the last good netsuite config`);
    }
  }
}
