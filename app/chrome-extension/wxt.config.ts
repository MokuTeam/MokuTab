import { defineConfig } from 'wxt';
import tailwindcss from '@tailwindcss/vite';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import { config } from 'dotenv';
import { readFileSync } from 'fs';
import { resolve } from 'path';

// Read before the .env files load: a manifest version override comes from the
// real environment only, never from a stray line in .env or .env.local.
const ENV_EXTENSION_VERSION = process.env.CHROME_EXTENSION_VERSION?.trim() || undefined;
const TEST_BUILD = process.env.MOKUTAB_TEST_BUILD === '1';

config({ path: resolve(process.cwd(), '.env') });
config({ path: resolve(process.cwd(), '.env.local') });

if (!ENV_EXTENSION_VERSION && process.env.CHROME_EXTENSION_VERSION) {
  console.warn(
    'CHROME_EXTENSION_VERSION in .env or .env.local is ignored: pass it in the environment ' +
      'of a test build, together with MOKUTAB_TEST_BUILD=1.',
  );
}

// Public RSA key (NOT a secret — Chrome publishes the `key` field in every installed
// manifest). Pinning it makes the unpacked-extension ID deterministic across machines,
// so everyone who builds this repo gets the same extension ID and the bridge's
// native-messaging `allowed_origins` whitelist works out of the box.
// Derived ID: bpjpdgkeelhkijkllcmogemkmndgeana
const DEFAULT_EXTENSION_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA6GcfzFpYKGf9KZNpdXCWXSK3JpsXE5kBnT0tGRrkXYYclQA3iIHbQtu6e7L8Hh8uDelB6+T64IIKU4lxMsruChCTshgdS51F6OT3+KNDGijeliZifV5nV6JR0h2X9qyMlvC+N727FziYjqbEIn+8o9skR8wP/1qsZbknB6nz2nZxhMtyqMOmI+fFw9dIsTcxEpz/0U15oMAeV8MpKgUHELij/obv90kC80E+5o1W+SMqzno5Aa5msBdq/57mQoTwmVyQ/fiRTHltAfC/NtN7uWtIz1HD8Ra52sjJN2JR19eAyZPg7bnfi1SfifnpVNylgTT53D0ANtcxpJlsjqyIYwIDAQAB';
const CHROME_EXTENSION_KEY = process.env.CHROME_EXTENSION_KEY ?? DEFAULT_EXTENSION_KEY;
/** 1 to 4 dot-separated numbers, each 0 to 65535 without leading zeros, as Chrome accepts. */
export function isChromeManifestVersion(value: string): boolean {
  const parts = value.split('.');
  return (
    parts.length <= 4 &&
    parts.every((part) => /^(0|[1-9]\d{0,4})$/.test(part) && Number(part) <= 65535)
  );
}

/**
 * Optional 1-4 part Chrome manifest version for local test builds (e.g.
 * 2.12.0.1, so Chrome never reuses a cached MV3 service worker across an
 * install or rollback to 2.12.0). It must come from the real environment
 * together with MOKUTAB_TEST_BUILD=1: a build where it differs from
 * package.json without the flag fails, so a release can never ship a version
 * someone left in their shell.
 */
function manifestVersionOverride(): string | undefined {
  const value = ENV_EXTENSION_VERSION;
  if (!value) return undefined;
  const packageVersion: string = JSON.parse(
    readFileSync(resolve(process.cwd(), 'package.json'), 'utf8'),
  ).version;
  if (value === packageVersion) return undefined;
  if (!TEST_BUILD) {
    throw new Error(
      `CHROME_EXTENSION_VERSION=${value} differs from package.json (${packageVersion}). ` +
        'It is for test builds only: set MOKUTAB_TEST_BUILD=1 as well, or unset it.',
    );
  }
  if (!isChromeManifestVersion(value)) {
    throw new Error(
      `CHROME_EXTENSION_VERSION=${value} is not a Chrome manifest version (1 to 4 numbers).`,
    );
  }
  return value;
}
const CHROME_EXTENSION_VERSION = manifestVersionOverride();
// Detect dev mode early for manifest-level switches
const IS_DEV = process.env.NODE_ENV !== 'production' && process.env.MODE !== 'production';

// One stamp per build: baked into the bundle as __BUILD_TIME__ and written to
// build-info.json. The extension compares the two to tell a stale running build
// from the dist/ on disk (chrome_reload_extension).
const BUILD_TIME = new Date().toISOString();

// See https://wxt.dev/api/config.html
export default defineConfig({
  modules: ['@wxt-dev/module-vue'],
  // Build into dist/ instead of WXT's default .output/ — dot-folders are hidden
  // in macOS Finder, which made "Load unpacked" painful for Mac users.
  outDir: 'dist',
  runner: {
    disabled: true,

    // chromiumArgs: [
    //   '--user-data-dir=' + homedir() + (process.platform === 'darwin'
    //     ? '/Library/Application Support/Google/Chrome'
    //     : process.platform === 'win32'
    //     ? '/AppData/Local/Google/Chrome/User Data'
    //     : '/.config/google-chrome'),
    //   '--remote-debugging-port=9222',
    // ],
  },
  manifest: {
    // Use environment variable for the key, fallback to undefined if not set
    key: CHROME_EXTENSION_KEY,
    ...(CHROME_EXTENSION_VERSION ? { version: CHROME_EXTENSION_VERSION } : {}),
    default_locale: 'en',
    name: '__MSG_extensionName__',
    description: '__MSG_extensionDescription__',
    permissions: [
      'nativeMessaging',
      'tabs',
      // chrome_session_tabs: agent tabs grouped under the session's name.
      'tabGroups',
      'activeTab',
      'scripting',
      'downloads',
      'webRequest',
      'webNavigation',
      'debugger',
      'history',
      'bookmarks',
      'offscreen',
      'storage',
      'alarms',
      // NetSuite module: the session store reads and sets one account host's
      // cookies (httpOnly included) without a tab or the debugger banner.
      'cookies',
      // chrome_watch_start readings without the debugger banner (needs the
      // per-extension "Allow User Scripts" toggle; falls back to CDP without it)
      'userScripts',
    ],
    host_permissions: ['<all_urls>'],
    action: {
      default_popup: 'popup.html',
      default_title: 'MokuTab',
    },
    web_accessible_resources: [
      {
        resources: ['/inject-scripts/*'],
        matches: ['<all_urls>'],
      },
    ],
    // CSP is production-only: dev server assets are blocked by strict CSP in dev mode.
    ...(IS_DEV
      ? {}
      : {
          content_security_policy: {
            // Allow inline styles injected by Vite (compiled CSS) and data images used in UI thumbnails
            extension_pages:
              "script-src 'self'; object-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:;",
          },
        }),
  },
  hooks: {
    'build:publicAssets': (_wxt, files) => {
      files.push({
        relativeDest: 'build-info.json',
        contents: JSON.stringify({ built_at: BUILD_TIME }),
      });
    },
  },
  vite: (env) => ({
    define: {
      __BUILD_TIME__: JSON.stringify(BUILD_TIME),
    },
    plugins: [
      // TailwindCSS v4 Vite plugin – no PostCSS config required
      tailwindcss(),
      // Ensure static assets are available as early as possible to avoid race conditions in dev
      // Copy workers/_locales/inject-scripts into the build output before other steps
      viteStaticCopy({
        targets: [
          {
            src: 'inject-scripts/*.js',
            dest: 'inject-scripts',
          },
          {
            src: '_locales/**/*',
            dest: '_locales',
          },
        ],
        // Use writeBundle so outDir exists for dev and prod
        hook: 'writeBundle',
        // Enable watch so changes to these files are reflected during dev
        watch: {
          // Use default patterns inferred from targets; explicit true enables watching
          // Vite plugin will watch src patterns and re-copy on change
        } as any,
      }) as any,
    ],
    build: {
      target: 'es2015',
      sourcemap: env.mode !== 'production',
      reportCompressedSize: false,
      chunkSizeWarningLimit: 1500,
      minify: false,
    },
  }),
});
