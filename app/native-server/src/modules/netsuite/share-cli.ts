/**
 * `mokutab-bridge ns-share`: show and change which NetSuite sessions may be
 * offered to teammates (share-policy.ts). The person runs it;
 * no MCP tool changes this policy.
 */

import { configFile } from '../../data-dir';
import {
  changeSharePolicy,
  readSharePolicy,
  shareDecision,
  type ShareChange,
  type SharePolicy,
} from './share-policy';

export interface NsShareOptions {
  action?: string;
  account?: string;
  profile?: string;
  json?: boolean;
  file?: string;
  out?: (line: string) => void;
  err?: (line: string) => void;
}

const ACTIONS = ['show', 'allow', 'revoke', 'deny', 'undeny'];

function describe(policy: SharePolicy, file: string): string[] {
  if (policy.problem !== null) {
    return [`Nothing is shared: ${policy.problem}.`, `Config file: ${file}`];
  }
  const lines = policy.allow.map((pair) => {
    const decision = shareDecision(policy, pair.profile, pair.account);
    const state = decision.allowed ? 'shareable' : `blocked (${decision.reason})`;
    return `  ${pair.account}  profile "${pair.profile}"  ${state}`;
  });
  return [
    lines.length > 0 ? 'Opted in for team sharing:' : 'Nothing is opted in for team sharing.',
    ...lines,
    ...(policy.denyAccounts.length > 0 ? [`Never shared: ${policy.denyAccounts.join(', ')}`] : []),
    `Config file: ${file}`,
  ];
}

export function runNsShare(options: NsShareOptions): number {
  const out = options.out ?? ((line: string) => console.log(line));
  const err = options.err ?? ((line: string) => console.error(line));
  const action = options.action ?? 'show';
  const file = options.file ?? configFile();

  if (!ACTIONS.includes(action)) {
    err(`Unknown action "${action}". Use one of: ${ACTIONS.join(', ')}.`);
    return 1;
  }
  const needsProfile = action === 'allow' || action === 'revoke';
  if (action !== 'show' && !options.account) {
    err(`ns-share ${action} needs an account id.`);
    return 1;
  }
  if (needsProfile && !options.profile?.trim()) {
    err(`ns-share ${action} needs --profile <name>.`);
    return 1;
  }

  let policy: SharePolicy;
  try {
    policy =
      action === 'show'
        ? readSharePolicy(file)
        : changeSharePolicy(
            {
              action,
              account: options.account,
              ...(needsProfile ? { profile: options.profile } : {}),
            } as ShareChange,
            file,
          );
  } catch (error: any) {
    err(`Nothing changed: ${error.message}`);
    return 1;
  }

  if (options.json) out(JSON.stringify({ file, ...policy }, null, 2));
  else describe(policy, file).forEach(out);
  return policy.problem === null ? 0 : 1;
}
