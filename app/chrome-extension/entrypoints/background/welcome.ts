import { STORAGE_KEYS } from '@/common/constants';

/**
 * Opens the welcome page once per profile.
 *
 * Chrome reports an extension loaded with --load-extension as a new install
 * on every browser start, so the install reason alone would open the page
 * again each time and session restore would pile the tabs up.
 * chrome.storage.local survives those starts, so a flag there decides.
 *
 * Returns whether the page was opened. Never throws: a storage error skips
 * the page rather than risk opening it on every start.
 */
export async function openWelcomeOnce(): Promise<boolean> {
  try {
    const stored = await chrome.storage.local.get(STORAGE_KEYS.WELCOME_SHOWN);
    if (stored?.[STORAGE_KEYS.WELCOME_SHOWN]) return false;
    await chrome.storage.local.set({ [STORAGE_KEYS.WELCOME_SHOWN]: true });
    await chrome.tabs.create({ url: chrome.runtime.getURL('/welcome.html') });
    return true;
  } catch (error) {
    console.warn('[MokuTab] welcome page skipped:', error);
    return false;
  }
}

/** Marks the welcome page as seen, so a profile that already has the extension never gets it. */
export async function markWelcomeShown(): Promise<void> {
  try {
    await chrome.storage.local.set({ [STORAGE_KEYS.WELCOME_SHOWN]: true });
  } catch {
    // Best effort: at worst the page opens once more.
  }
}

/** The welcome part of runtime.onInstalled: the page on install, the flag on update. */
export async function welcomeOnInstalled(reason: string): Promise<void> {
  if (reason === 'install') await openWelcomeOnce();
  else if (reason === 'update') await markWelcomeShown();
}
