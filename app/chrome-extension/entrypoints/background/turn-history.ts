/**
 * The addresses of a turn (codes of a sign-in among them) stay in Chrome's own
 * history, as after any sign-in, but no tool shows them until Chrome is closed.
 * The same holds for what the person downloads. Only salted hashes are kept, so that no address
 * is written down here. Imports nothing, like closed-tabs.ts.
 */

export const KEY = 'turnPages';
const LIMIT = 2_000;
let known: Promise<{ salt: string; pages: Set<string> }> | undefined;
let any = false;

/** Known without a wait: most of the time there is nothing to leave out. */
export function hasTurnPages(): boolean {
  return any;
}

/** What a new worker finds: `read` is the one look into the storage at its start. */
export async function findTurnPages(read: Promise<Record<string, any>>): Promise<void> {
  any ||= Boolean((await read)?.[KEY]?.pages?.length);
}

function read() {
  known ??= chrome.storage.local.get(KEY).then((stored) => {
    const { salt = crypto.randomUUID(), pages = [] } = stored?.[KEY] ?? {};
    return { salt, pages: new Set<string>(pages) };
  });
  return known;
}

async function hash(salt: string, url: string): Promise<string> {
  const bytes = new TextEncoder().encode(salt + url);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return btoa(String.fromCharCode(...digest.subarray(0, 12)));
}

export async function hideFromHistory(url: string): Promise<void> {
  any = true;
  const { salt, pages } = await read();
  const page = await hash(salt, url);
  if (pages.has(page)) return;
  pages.add(page);
  await chrome.storage.local.set({ [KEY]: { salt, pages: [...pages].slice(-LIMIT) } });
}

/** Works for a page of the history and for a download. */
export async function withoutTurnPages<T extends object>(items: T[]): Promise<T[]> {
  const { salt, pages } = await read();
  if (!pages.size) return items;
  const hidden = await Promise.all(
    items.map(async (item: { url?: string; finalUrl?: string }) => {
      // Not by its referrer: an agent can work on the same page.
      const urls = [item.url, item.finalUrl].filter((url) => url !== undefined);
      return (await Promise.all(urls.map((url) => hash(salt, url)))).some((page) =>
        pages.has(page),
      );
    }),
  );
  return items.filter((_item, i) => !hidden[i]);
}

/** A new start of Chrome. */
export async function forgetTurnPages(): Promise<void> {
  known = undefined;
  any = false;
  await chrome.storage.local.remove(KEY);
}
