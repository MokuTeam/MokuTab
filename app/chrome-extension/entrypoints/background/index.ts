import { initNativeHostListener } from './native-host';
import { removeLegacyData } from './legacy-cleanup';
import { installOwnerTabListeners } from './owner-tabs';
import { markWelcomeShown, openWelcomeOnce } from './welcome';

/**
 * Background script entry point
 * Initializes all background services and listeners
 */
export default defineBackground(() => {
  chrome.runtime.onInstalled.addListener((details) => {
    if (details.reason === 'install') {
      // The welcome page, once per profile (a command-line load "installs" on every start)
      void openWelcomeOnce();
    }
    if (details.reason === 'update') {
      void markWelcomeShown();
      // Drop data only the removed upstream features wrote (best effort)
      void removeLegacyData();
    }
  });

  // Owner tab sets: banners come back after a reload, closed tabs leave the registry.
  installOwnerTabListeners();

  // Initialize core services
  initNativeHostListener();
});
