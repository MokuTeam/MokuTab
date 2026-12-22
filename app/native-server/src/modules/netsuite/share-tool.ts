/**
 * The `netsuite_session_shared` tool: list what teammates offer and what is
 * borrowed, and return a borrowed session. There is no take action: the
 * one-time key is made by a person in the popup, so an agent cannot start one.
 * Every reply is metadata only.
 */

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { normalizeAccountOrHost } from './account';
import type { ShareImport } from './share-import';

const reply = (body: Record<string, unknown>, isError = false): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(body) }],
  ...(isError ? { isError: true } : {}),
});

export async function shareTool(
  share: ShareImport,
  args: Record<string, any>,
  named: string | null,
  connected: string[],
): Promise<CallToolResult> {
  // Like the other session tools: with several profiles connected and none named, refuse.
  const profile = named ?? (connected.length === 1 ? connected[0] : null);
  if (!profile && connected.length > 1) {
    return reply(
      {
        error: 'ProfileRequired',
        message: `${connected.length} Chrome profiles are connected (${connected.join(', ')}): pass profile`,
      },
      true,
    );
  }
  if (!profile)
    return reply({ error: 'NoProfile', message: 'no Chrome profile is connected' }, true);
  if (args?.action === 'list') {
    const pending = await share.pending(profile);
    return reply({
      profile,
      offered: pending.map((t) => ({
        take_id: t.take_id,
        account: t.account,
        user: t.user,
        ready: t.ready === true,
      })),
      borrowed: await share.borrowed(profile),
    });
  }
  if (args?.action === 'return') {
    const account = normalizeAccountOrHost(args?.account);
    if (!account) {
      return reply(
        { error: 'BadArguments', message: 'return needs the account to give back' },
        true,
      );
    }
    const out = await share.returnShared(profile, account.account);
    return reply({ account: account.account, erased: out.erased, reported: out.reported });
  }
  return reply({ error: 'BadArguments', message: 'action is list or return' }, true);
}
