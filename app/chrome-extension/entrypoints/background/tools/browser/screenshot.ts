import { createErrorResponse, ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from '@mokuhub/mokutab-shared';
import { TOOL_MESSAGE_TYPES } from '@/common/message-types';
import {
  canvasToDataURL,
  createImageBitmapFromUrl,
  cropAndResizeImage,
  stitchImages,
  compressImage,
} from '../../../../utils/image-utils';
import { screenshotContextManager } from '@/utils/screenshot-context';
import { layOutAgentTab } from '../../agent-tabs';
import { isAgentTab, onDialogOpened, watchDuringCall } from './dialog-tracker';
import { DialogOpenError, openDialog, runUnlessDialog, stopOnDialog } from './settle';

// Screenshot-specific constants
const SCREENSHOT_CONSTANTS = {
  SCROLL_DELAY_MS: 350, // Time to wait after scroll for rendering and lazy loading
  CAPTURE_STITCH_DELAY_MS: 50, // Small delay between captures in a scroll sequence
  MAX_CAPTURE_PARTS: 50, // Maximum number of parts to capture (for infinite scroll pages)
  MAX_CAPTURE_HEIGHT_PX: 50000, // Maximum height in pixels to capture
  PIXEL_TOLERANCE: 1,
  SCRIPT_INIT_DELAY: 100, // Delay for script initialization
} as {
  readonly SCROLL_DELAY_MS: number;
  CAPTURE_STITCH_DELAY_MS: number; // This one is mutable
  readonly MAX_CAPTURE_PARTS: number;
  readonly MAX_CAPTURE_HEIGHT_PX: number;
  readonly PIXEL_TOLERANCE: number;
  readonly SCRIPT_INIT_DELAY: number;
};

// Adjust CAPTURE_STITCH_DELAY_MS to respect Chrome's capture rate if available in runtime
// Some TS typings don't expose MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND; use a safe cast with a sane fallback.
const __MAX_CAP_RATE: number | undefined = (chrome.tabs as any)
  ?.MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND;
if (typeof __MAX_CAP_RATE === 'number' && __MAX_CAP_RATE > 0) {
  // Minimum interval between consecutive captureVisibleTab calls (ms)
  const minIntervalMs = Math.ceil(1000 / __MAX_CAP_RATE);
  // Our capture loop already waits SCROLL_DELAY_MS between scroll and capture; add any extra delay needed
  const requiredExtraDelay = Math.max(0, minIntervalMs - SCREENSHOT_CONSTANTS.SCROLL_DELAY_MS);
  SCREENSHOT_CONSTANTS.CAPTURE_STITCH_DELAY_MS = Math.max(
    requiredExtraDelay,
    SCREENSHOT_CONSTANTS.CAPTURE_STITCH_DELAY_MS,
  );
}

interface ScreenshotToolParams {
  name: string;
  selector?: string;
  tabId?: number;
  background?: boolean;
  windowId?: number;
  width?: number;
  height?: number;
  storeBase64?: boolean;
  fullPage?: boolean;
  savePng?: boolean;
  maxHeight?: number; // Maximum height to capture in pixels (for infinite scroll pages)
}

/** Page details returned by screenshot-helper content script */
interface ScreenshotPageDetails {
  totalWidth: number;
  totalHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  devicePixelRatio: number;
  currentScrollX: number;
  currentScrollY: number;
}

const PAGE_DETAILS_REQUIRED_FIELDS: Array<keyof ScreenshotPageDetails> = [
  'totalWidth',
  'totalHeight',
  'viewportWidth',
  'viewportHeight',
  'devicePixelRatio',
  'currentScrollX',
  'currentScrollY',
];

/**
 * Validates and asserts that the response from content script contains valid page details
 */
function assertValidPageDetails(details: unknown): ScreenshotPageDetails {
  if (!details || typeof details !== 'object') {
    throw new Error(
      'Screenshot helper did not respond. The content script may not be injected or cannot run on this page.',
    );
  }

  const candidate = details as Partial<ScreenshotPageDetails>;
  const invalidFields = PAGE_DETAILS_REQUIRED_FIELDS.filter(
    (field) => typeof candidate[field] !== 'number' || !Number.isFinite(candidate[field]),
  );

  if (invalidFields.length > 0) {
    throw new Error(
      `Screenshot helper returned invalid page details (missing/invalid: ${invalidFields.join(', ')}).`,
    );
  }

  return candidate as ScreenshotPageDetails;
}

/** Everything the response needs to describe one capture. */
export interface ScreenshotContentInput {
  name: string;
  tabId?: number;
  url?: string;
  width?: number;
  height?: number;
  /** Base64 image payload with no `data:` prefix. Absent when storeBase64 was false. */
  base64?: string;
  mimeType?: string;
  fileSaved?: boolean;
  filename?: string;
  fullPath?: string;
  downloadId?: number;
  saveError?: string;
}

/** Decoded byte count of a base64 string, without decoding it. */
export function base64ByteLength(data: string): number {
  const clean = data.replace(/[^A-Za-z0-9+/]/g, '');
  return Math.floor((clean.length * 3) / 4);
}

/**
 * Build the content blocks for a capture: the image as a real MCP image block
 * so the client can display it, plus a small JSON metadata block.
 *
 * The base64 payload is never put in the text block. Serialized into JSON it
 * costs the caller a large amount of context for something no client renders.
 */
export function buildScreenshotContent(input: ScreenshotContentInput): ToolResult['content'] {
  const content: ToolResult['content'] = [];
  const hasImage = typeof input.base64 === 'string' && input.base64.length > 0;
  const mimeType = input.mimeType || 'image/jpeg';

  if (hasImage) {
    content.push({ type: 'image', data: input.base64 as string, mimeType });
  }

  const metadata: Record<string, unknown> = {
    success: true,
    message: `Screenshot [${input.name}] captured successfully`,
    tabId: input.tabId,
    url: input.url,
    name: input.name,
    width: input.width,
    height: input.height,
    image_returned: hasImage,
  };
  if (hasImage) {
    metadata.mimeType = mimeType;
    metadata.bytes = base64ByteLength(input.base64 as string);
  }
  metadata.fileSaved = input.fileSaved === true;
  if (input.filename !== undefined) metadata.filename = input.filename;
  if (input.fullPath !== undefined) metadata.fullPath = input.fullPath;
  if (input.downloadId !== undefined) metadata.downloadId = input.downloadId;
  if (input.saveError !== undefined) metadata.saveError = input.saveError;

  content.push({ type: 'text', text: JSON.stringify(metadata) });
  return content;
}

function dialogBlocksCaptureMessage(
  tabId: number,
  dialog: { type: string; message: string },
): string {
  return (
    `A JS ${dialog.type} dialog is open on tab ${tabId}: "${dialog.message}". ` +
    'The page cannot be captured until it is answered: call chrome_handle_dialog (accept or ' +
    'dismiss), then take the screenshot again.'
  );
}

/** One picture of a tab's viewport, in device pixels. */
interface ViewportShot {
  dataUrl: string;
  widthCss: number;
  heightCss: number;
}

/**
 * A capture ends before the bridge gives up on the call (120 s), so the caller
 * learns why, and the tab's next calls do not wait for a capture nobody reads.
 */
const CAPTURE_BUDGET_MS = 100_000;

function captureTooLongError(): Error {
  return new Error(
    `The capture took more than ${CAPTURE_BUDGET_MS / 1000} s and was stopped. ` +
      'Capture less of the page: a plain viewport screenshot, or one element with selector.',
  );
}

/** Wait for `run` until `deadline`. Its work is not cancelled, only no longer waited for. */
async function within<T>(deadline: number, run: () => Promise<T>): Promise<T> {
  const left = deadline - Date.now();
  if (left <= 0) throw captureTooLongError();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(captureTooLongError()), left);
  });
  try {
    return await Promise.race([run(), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The document in the tab's main frame: another id means that the page was replaced. */
async function documentIdOf(tabId: number): Promise<string | undefined> {
  return (await chrome.webNavigation.getFrame({ tabId, frameId: 0 }))?.documentId;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * After a failed capture: in the middle of a navigation the failure comes at
 * once and the new page must arrive first. And when the person presses Cancel,
 * Chrome fails the commands in flight before it reports the Cancel.
 */
const AFTER_FAILURE_PAUSE_MS = 500;

/**
 * Notices when the person presses Cancel on Chrome's debugging bar: they want
 * the debugger gone, so a capture must not attach it again. Check it right
 * before each attach, and after a failure only once the pause above is over.
 */
function watchForCancel(tabId: number) {
  let canceled = false;
  const onDetach = (source: chrome.debugger.Debuggee, reason: string) => {
    if (source.tabId === tabId && reason === 'canceled_by_user') canceled = true;
  };
  chrome.debugger.onDetach.addListener(onDetach);
  return {
    canceled: () => canceled,
    check: () => {
      if (!canceled) return;
      throw new Error(
        `The person pressed Cancel on Chrome's debugging bar, so the capture of tab ${tabId} was stopped.`,
      );
    },
    stop: () => chrome.debugger.onDetach.removeListener(onDetach),
  };
}

type CancelWatch = ReturnType<typeof watchForCancel>;

const SCREENCAST_STOP_TIMEOUT_MS = 1_000;

/**
 * What CDP sees of a tab, shown in its window or not. `timeoutMs` covers all
 * commands together. A session that ends meanwhile ends the capture: when the
 * person pressed Cancel, a command must not attach the debugger again.
 */
async function captureOverCdp(
  tabId: number,
  timeoutMs: number,
  hidden: boolean,
): Promise<ViewportShot> {
  const { cdpSessionManager } = await import('@/utils/cdp-session-manager');
  const deadline = Date.now() + timeoutMs;
  const timeLeft = () => ({ timeoutMs: Math.max(1, deadline - Date.now()), attach: false });
  return cdpSessionManager.withSession(tabId, 'screenshot', async () => {
    // A hidden page that does not change draws no frame, and a capture of it can
    // wait for one until its time is up (seen on Linux). A screencast makes the
    // page draw, and it stays hidden.
    if (hidden) {
      await cdpSessionManager
        .startScreencast(tabId, 'screenshot', undefined, timeLeft())
        .catch((error) => console.warn('Capturing without a screencast:', error));
    }
    try {
      const metrics: any = await cdpSessionManager.sendCommand(
        tabId,
        'Page.getLayoutMetrics',
        {},
        timeLeft(),
      );
      const viewport = metrics?.layoutViewport || metrics?.visualViewport || {};
      const shot: any = await cdpSessionManager.sendCommand(
        tabId,
        'Page.captureScreenshot',
        { format: 'png' },
        timeLeft(),
      );
      const base64Data = typeof shot?.data === 'string' ? shot.data : '';
      if (!base64Data) throw new Error('CDP Page.captureScreenshot returned empty data');
      return {
        dataUrl: `data:image/png;base64,${base64Data}`,
        widthCss: Math.round(viewport.clientWidth || 800),
        heightCss: Math.round(viewport.clientHeight || 600),
      };
    } finally {
      if (hidden) {
        await cdpSessionManager
          .stopScreencast(tabId, 'screenshot', { timeoutMs: SCREENCAST_STOP_TIMEOUT_MS })
          .catch(() => undefined);
      }
    }
  });
}

/**
 * How long each try to capture a hidden tab may take; 60 s together, half of
 * the bridge's limit for a call. The first one is short: Chrome can leave a
 * capture without an answer, because the page navigated away meanwhile (a login
 * redirect) or for no visible reason, and then answers the next one at once. A
 * busy page is asked again until it has time.
 */
const HIDDEN_CAPTURE_TRIES_MS = [1_000, 5_000, 10_000, 20_000, 24_000];
/** One try on a visible tab: the helper path needs the rest of the time after it. */
const VISIBLE_CAPTURE_TRY_MS = 30_000;

/**
 * Capture a hidden tab where it is. It is never brought into view for that: an
 * agent's tab stays in the minimized agents window, a person's tab behind the
 * one they look at. `mayGoOn` throws when no picture may be taken any more.
 */
async function captureHiddenTab(
  tabId: number,
  deadline: number,
  cancelWatch: CancelWatch,
  mayGoOn?: () => Promise<void>,
): Promise<ViewportShot> {
  let failure: unknown;
  // The dialog ends the call. No more tries then, also when it is answered soon.
  let dialogOpened = false;
  const stopWatching = onDialogOpened(tabId, () => {
    dialogOpened = true;
  });
  try {
    for (const tryMs of HIDDEN_CAPTURE_TRIES_MS) {
      await mayGoOn?.();
      const timeoutMs = Math.min(tryMs, deadline - Date.now());
      if (timeoutMs <= 0) throw captureTooLongError();
      cancelWatch.check();
      try {
        return await captureOverCdp(tabId, timeoutMs, true);
      } catch (error) {
        failure = error;
      }
      if (dialogOpened) break;
      await pause(AFTER_FAILURE_PAUSE_MS);
      cancelWatch.check();
    }
  } finally {
    stopWatching();
  }
  throw new Error(
    `Tab ${tabId} is not the visible tab of its window and could not be captured there ` +
      `(${failure instanceof Error ? failure.message : String(failure)}). It was not moved or shown. ` +
      'Try again when the page is idle; DevTools must not be open on it.',
  );
}

/** How long a sleeping page may take to load again, or to answer that it runs. */
const WAKE_TIMEOUT_MS = 15_000;
const WAKE_CHECK_MS = 100;
/** How long each step that puts the page back may take: the reply waits for it. */
const RESET_TIMEOUT_MS = 5_000;

async function setLifecycleState(
  tabId: number,
  state: 'active' | 'frozen',
  timeoutMs: number,
): Promise<boolean> {
  const { cdpSessionManager } = await import('@/utils/cdp-session-manager');
  try {
    await cdpSessionManager.sendCommand(
      tabId,
      'Page.setWebLifecycleState',
      { state },
      { timeoutMs },
    );
    return true;
  } catch (error) {
    console.warn(`Could not set the tab ${state}:`, error);
    return false;
  }
}

/** Without its page: dropped to save memory, or restored with the browser and not loaded yet. */
function isUnloaded(tab: chrome.tabs.Tab): boolean {
  return tab.discarded || tab.status === 'unloaded';
}

/**
 * Chrome puts hidden tabs to sleep to save memory: it freezes the page or drops
 * it. Showing the tab would wake it. This does the same, and the tab stays
 * where it is. A capture that the page still does not answer reports it.
 * Returns what puts a person's frozen tab back to sleep; an agent goes on
 * working with its own tab, so that one stays awake. A person's dropped page is
 * not loaded: that would act in their session, and a screenshot only reads.
 */
async function wakeHiddenTab(tab: chrome.tabs.Tab): Promise<(() => Promise<void>) | undefined> {
  const tabId = tab.id!;
  if (isUnloaded(tab)) {
    if (!(await isAgentTab(tabId))) {
      throw new Error(
        `Tab ${tabId} is asleep: Chrome has not loaded its page. It is not an agent's tab, and a ` +
          'capture would have to load the page, so nothing was done. Lease a tab with its URL ' +
          '(chrome_lease_tab), or let the person open the tab first.',
      );
    }
    await chrome.tabs.reload(tabId);
    const deadline = Date.now() + WAKE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, WAKE_CHECK_MS));
      const now = await chrome.tabs.get(tabId);
      if (!isUnloaded(now) && now.status === 'complete') break;
    }
    return undefined;
  }
  if (!tab.frozen) return undefined;
  if (!(await setLifecycleState(tabId, 'active', WAKE_TIMEOUT_MS))) {
    await pause(AFTER_FAILURE_PAUSE_MS);
  }
  if (await isAgentTab(tabId)) return undefined;
  return async () => {
    // Not when the person opened the tab meanwhile, and not under a dialog.
    if (openDialog(tabId) || (await isTabVisible(await chrome.tabs.get(tabId)))) return;
    await setLifecycleState(tabId, 'frozen', RESET_TIMEOUT_MS);
  };
}

/** How the helper path works with the page. */
interface PageAccess {
  /** Ask the helper in the page. `onSend` runs when the message really goes out. */
  ask: (message: Record<string, unknown>, onSend?: () => void) => Promise<any>;
  /** What the tab's viewport shows now, as a data URL. */
  shoot: () => Promise<string>;
  /**
   * Hidden tabs only: let the page react to what came into view. A hidden page
   * draws a frame only when it is captured, so lazy content loads and the layout
   * moves after a first picture, not before it.
   */
  settle?: () => Promise<void>;
}

/** Active in a window that is not minimized: what captureVisibleTab would show. */
async function isTabVisible(tab: chrome.tabs.Tab): Promise<boolean> {
  if (!tab.active) return false;
  try {
    const win = await chrome.windows.get(tab.windowId);
    return win.state !== 'minimized';
  } catch {
    return false;
  }
}

/**
 * Tool for capturing screenshots of web pages
 */
class ScreenshotTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.SCREENSHOT;

  /**
   * Execute screenshot operation
   */
  async execute(args: ScreenshotToolParams): Promise<ToolResult> {
    const { name = 'screenshot', selector, storeBase64 = false, fullPage = false } = args;
    // A PNG in Downloads shows Chrome's download notice to the person, so
    // without being asked for it is written only when nothing else carries the image.
    const savePng = args.savePng ?? storeBase64 !== true;

    console.log(`Starting screenshot with options:`, args);
    const deadline = Date.now() + CAPTURE_BUDGET_MS;

    // Resolve target tab (explicit or active)
    const explicit = await this.tryGetTab(args.tabId);
    const tab = explicit || (await this.getActiveTabOrThrowInWindow(args.windowId));

    // Check URL restrictions
    if (
      tab.url?.startsWith('chrome://') ||
      tab.url?.startsWith('edge://') ||
      tab.url?.startsWith('https://chrome.google.com/webstore') ||
      tab.url?.startsWith('https://microsoftedge.microsoft.com/')
    ) {
      return createErrorResponse(
        'Cannot capture special browser pages or web store pages due to security restrictions.',
      );
    }

    const open = openDialog(tab.id!);
    if (open) return createErrorResponse(dialogBlocksCaptureMessage(tab.id!, open));

    let finalImageDataUrl: string | undefined;
    let finalImageWidthCss: number | undefined;
    let finalImageHeightCss: number | undefined;
    const results: any = { fileSaved: false };
    let imageBase64: string | undefined;
    let imageMimeType: string | undefined;
    let imageWidth: number | undefined;
    let imageHeight: number | undefined;
    let originalScroll: { x: number; y: number } | null = null;
    let didPreparePage = false;
    let pageDetails: ScreenshotPageDetails | undefined;

    // captureVisibleTab shoots whatever tab is showing in the window. When the
    // target is not that tab (a background or leased tab), only CDP can capture
    // it, and a failure must be an error, never another tab's pixels.
    const targetVisible = await isTabVisible(tab);
    // Parts of two documents do not fit together, and a rectangle measured in
    // one says nothing about the other. A plain capture takes what is there.
    let documentId: string | undefined;
    const assertSameDocument = async (): Promise<void> => {
      if (!fullPage && !selector) return;
      if ((await documentIdOf(tab.id!)) === documentId) return;
      throw new Error(
        `The page on tab ${tab.id} was replaced by another one during the capture (it navigated or ` +
          'reloaded), so there is no picture. Take the screenshot again when the page is ready.',
      );
    };
    const cancelWatch = watchForCancel(tab.id!);
    // The capture scrolls the page. Nobody sees that in a hidden tab, but a
    // person who opens their tab meanwhile would.
    const assertStillHidden = async (): Promise<void> => {
      if (targetVisible || (await isAgentTab(tab.id!))) return;
      const now = await chrome.tabs.get(tab.id!);
      if (!(await isTabVisible(now))) return;
      throw new Error(
        `The person opened tab ${tab.id} during the capture, so it was stopped and the page was put back. ` +
          'Take the screenshot again: a visible tab is captured as it is.',
      );
    };
    const assertMayGoOn = async (): Promise<void> => {
      cancelWatch.check();
      await assertSameDocument();
      await assertStillHidden();
    };
    const shootVisibleTab = async (): Promise<string> => {
      // captureVisibleTab takes whatever tab the window shows at that moment.
      const assertStillShown = async (): Promise<void> => {
        const now = await chrome.tabs.get(tab.id!);
        if (now.windowId === tab.windowId && (await isTabVisible(now))) return;
        throw new Error(
          `Tab ${tab.id} is not the visible tab of its window any more (the person switched to another tab ` +
            'or minimized the window), so there is no picture. Take the screenshot again.',
        );
      };
      await assertStillShown();
      const dataUrl = await within(deadline, () =>
        // Without a window id it shoots the last-focused window, which may not
        // hold this tab at all.
        chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' }),
      );
      await assertStillShown();
      return dataUrl;
    };
    const page: PageAccess = {
      ask: async (message, onSend) => {
        cancelWatch.check();
        await assertStillHidden();
        try {
          return await stopOnDialog(tab.id!, () =>
            within(deadline, () => {
              onSend?.();
              // A hidden page runs timers once a second, so the helper does not
              // wait there: settle does it here.
              return this.sendMessageToTab(tab.id!, { ...message, answerAtOnce: !targetVisible });
            }),
          );
        } catch (error) {
          // A replaced page has no helper: say that, not "no receiver".
          if (!(error instanceof DialogOpenError)) await assertSameDocument();
          throw error;
        }
      },
      shoot: async () => {
        const dataUrl = targetVisible
          ? await shootVisibleTab()
          : (
              await stopOnDialog(tab.id!, () =>
                captureHiddenTab(tab.id!, deadline, cancelWatch, assertMayGoOn),
              )
            ).dataUrl;
        await assertMayGoOn();
        return dataUrl;
      },
      settle: targetVisible
        ? undefined
        : async () => {
            await page.shoot();
            await new Promise((resolve) =>
              setTimeout(resolve, SCREENSHOT_CONSTANTS.SCROLL_DELAY_MS),
            );
          },
    };
    let shownUrl = tab.url;
    let putBackToSleep: (() => Promise<void>) | undefined;
    let endWatch: (() => Promise<void>) | undefined;

    try {
      if (!targetVisible) {
        if (tab.width === 0) await within(deadline, () => layOutAgentTab(tab.id!));
        putBackToSleep = await wakeHiddenTab(tab);
      }
      cancelWatch.check();

      const background = args.background === true || !targetVisible;
      // CDP path: background=true with simple viewport capture (no fullPage, no selector)
      const canUseCdpCapture = background && !fullPage && !selector;

      // === Path 1: CDP viewport capture (no content script needed) ===
      if (canUseCdpCapture) {
        try {
          const tabId = tab.id!;
          const shot = await runUnlessDialog(tabId, () =>
            targetVisible
              ? captureOverCdp(tabId, VISIBLE_CAPTURE_TRY_MS, false)
              : captureHiddenTab(tabId, deadline, cancelWatch),
          );
          cancelWatch.check();
          finalImageDataUrl = shot.dataUrl;
          finalImageWidthCss = shot.widthCss;
          finalImageHeightCss = shot.heightCss;
        } catch (e) {
          // The helper path below takes over for a visible tab only.
          if (e instanceof DialogOpenError || !targetVisible) throw e;
          await pause(AFTER_FAILURE_PAUSE_MS);
          cancelWatch.check();
          console.warn('CDP viewport capture failed, falling back to helper path:', e);
        }
      }

      // === Path 2: Helper-assisted capture (requires content script) ===
      if (!finalImageDataUrl) {
        // Not on a person's visible tab: attaching the debugger there would show
        // Chrome's debugging bar in it.
        if (!targetVisible || (await isAgentTab(tab.id!))) {
          endWatch = await watchDuringCall(tab.id!);
        }
        // Always inject helper when we need pageDetails
        await stopOnDialog(tab.id!, () =>
          within(deadline, () =>
            this.injectContentScript(tab.id!, ['inject-scripts/screenshot-helper.js']),
          ),
        );
        documentId = await documentIdOf(tab.id!);
        await new Promise((resolve) => setTimeout(resolve, SCREENSHOT_CONSTANTS.SCRIPT_INIT_DELAY));

        // Prepare page (hide scrollbars, handle fixed elements)
        const prepareResp = await page.ask(
          {
            action: TOOL_MESSAGE_TYPES.SCREENSHOT_PREPARE_PAGE_FOR_CAPTURE,
            options: { fullPage },
          },
          () => {
            // The page changes its styles before it answers, so a dialog that
            // opens in between still leaves something to reset.
            didPreparePage = true;
          },
        );
        if (!prepareResp || prepareResp.success !== true) {
          throw new Error(
            'Screenshot helper did not acknowledge page preparation. The content script may not be injected or cannot run on this page.',
          );
        }

        // Before the page is measured: its size can change with the first frame.
        await page.settle?.();

        // Get page details with validation
        const rawPageDetails = await page.ask({
          action: TOOL_MESSAGE_TYPES.SCREENSHOT_GET_PAGE_DETAILS,
        });
        pageDetails = assertValidPageDetails(rawPageDetails);
        originalScroll = { x: pageDetails.currentScrollX, y: pageDetails.currentScrollY };

        if (fullPage) {
          this.logInfo('Capturing full page...');
          finalImageDataUrl = await this._captureFullPage(args, pageDetails, page);
          // Compute final CSS size
          if (args.width && args.height) {
            finalImageWidthCss = args.width;
            finalImageHeightCss = args.height;
          } else if (args.width && !args.height) {
            finalImageWidthCss = args.width;
            const ratio = pageDetails.totalHeight / pageDetails.totalWidth;
            finalImageHeightCss = Math.round(args.width * ratio);
          } else if (!args.width && args.height) {
            finalImageHeightCss = args.height;
            const ratio = pageDetails.totalWidth / pageDetails.totalHeight;
            finalImageWidthCss = Math.round(args.height * ratio);
          } else {
            finalImageWidthCss = pageDetails.totalWidth;
            finalImageHeightCss = pageDetails.totalHeight;
          }
        } else if (selector) {
          this.logInfo(`Capturing element: ${selector}`);
          finalImageDataUrl = await this._captureElement(args, pageDetails.devicePixelRatio, page);
          if (args.width && args.height) {
            finalImageWidthCss = args.width;
            finalImageHeightCss = args.height;
          } else {
            finalImageWidthCss = pageDetails.viewportWidth;
            finalImageHeightCss = pageDetails.viewportHeight;
          }
        } else {
          // Visible area only
          this.logInfo('Capturing visible area...');
          finalImageDataUrl = await page.shoot();
          finalImageWidthCss = pageDetails.viewportWidth;
          finalImageHeightCss = pageDetails.viewportHeight;
        }
      }

      if (!finalImageDataUrl) {
        throw new Error('Failed to capture image data');
      }
      // The page can have navigated since the tab was read.
      shownUrl = (await chrome.tabs.get(tab.id!).catch(() => tab)).url;

      // 2. Process output
      // Update screenshot context for coordinate scaling by tools like chrome_computer
      const setScreenshotContext = (shotWidth: number, shotHeight: number) => {
        try {
          if (typeof finalImageWidthCss !== 'number' || typeof finalImageHeightCss !== 'number') {
            return;
          }
          let hostname = '';
          try {
            hostname = shownUrl ? new URL(shownUrl).hostname : '';
          } catch {
            // ignore
          }
          // Use pageDetails if available, otherwise fall back to final image dimensions
          const viewportWidth = pageDetails?.viewportWidth ?? finalImageWidthCss;
          const viewportHeight = pageDetails?.viewportHeight ?? finalImageHeightCss;
          screenshotContextManager.setContext(tab.id!, {
            screenshotWidth: shotWidth,
            screenshotHeight: shotHeight,
            viewportWidth,
            viewportHeight,
            devicePixelRatio: pageDetails?.devicePixelRatio,
            hostname,
          });
        } catch (e) {
          console.warn('Failed to set screenshot context:', e);
        }
      };
      setScreenshotContext(finalImageWidthCss as number, finalImageHeightCss as number);

      if (storeBase64 === true) {
        // Compress image for base64 output to reduce size
        const compressed = await compressImage(finalImageDataUrl, {
          scale: 0.7, // Reduce dimensions by 30%
          quality: 0.8, // 80% quality for good balance
          format: 'image/jpeg', // JPEG for better compression
        });

        // Keep the payload (without the data: prefix) for the image block built
        // at the end. storeBase64 and savePng are independent: no early return,
        // so a caller can ask for the image and a file in one call.
        imageBase64 = compressed.dataUrl.replace(/^data:image\/[^;]+;base64,/, '');
        imageMimeType = compressed.mimeType;
        imageWidth = compressed.width;
        imageHeight = compressed.height;
        // The client sees the compressed image, so coordinates it reads off that
        // image are in ITS pixel space. Re-pin the context to those dimensions
        // or chrome_computer scales clicks from a space nobody looked at.
        setScreenshotContext(compressed.width, compressed.height);
      }

      if (savePng === true) {
        // Save PNG file to downloads
        this.logInfo('Saving PNG...');
        try {
          // Generate filename
          const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
          const filename = `${name.replace(/[^a-z0-9_-]/gi, '_') || 'screenshot'}_${timestamp}.png`;

          // Use Chrome's download API to save the file
          const downloadId = await chrome.downloads.download({
            url: finalImageDataUrl,
            filename: filename,
            saveAs: false,
          });

          results.downloadId = downloadId;
          results.filename = filename;
          results.fileSaved = true;

          // Try to get the full file path
          try {
            // Wait a moment to ensure download info is updated
            await new Promise((resolve) => setTimeout(resolve, 100));

            // Search for download item to get full path
            const [downloadItem] = await chrome.downloads.search({ id: downloadId });
            if (downloadItem && downloadItem.filename) {
              // Add full path to response
              results.fullPath = downloadItem.filename;
            }
          } catch (pathError) {
            console.warn('Could not get full file path:', pathError);
          }
        } catch (error) {
          console.error('Error saving PNG file:', error);
          results.saveError = String(error instanceof Error ? error.message : error);
        }
      }
    } catch (error) {
      if (error instanceof DialogOpenError) {
        return createErrorResponse(dialogBlocksCaptureMessage(tab.id!, error.dialog));
      }
      console.error('Error during screenshot execution:', error);
      return createErrorResponse(
        `Screenshot error: ${error instanceof Error ? error.message : JSON.stringify(error)}`,
      );
    } finally {
      // 3. Reset page only if we prepared it
      if (didPreparePage) {
        try {
          // Only include scroll position if we successfully captured it
          const resetMessage: Record<string, unknown> = {
            action: TOOL_MESSAGE_TYPES.SCREENSHOT_RESET_PAGE_AFTER_CAPTURE,
          };
          if (originalScroll) {
            resetMessage.scrollX = originalScroll.x;
            resetMessage.scrollY = originalScroll.y;
          }
          // Sent before looking for a dialog: a page that waits on one resets
          // itself as soon as it is answered, and the reply does not wait for that.
          const reset = this.sendMessageToTab(tab.id!, resetMessage);
          reset.catch(() => undefined);
          await stopOnDialog(tab.id!, () => within(Date.now() + RESET_TIMEOUT_MS, () => reset));
        } catch (err) {
          console.warn('Failed to reset page, tab might have closed:', err);
        }
      }
      if (!cancelWatch.canceled()) await putBackToSleep?.().catch(() => undefined);
      await endWatch?.();
      cancelWatch.stop();
    }

    this.logInfo('Screenshot completed!');

    return {
      content: buildScreenshotContent({
        name,
        tabId: tab.id,
        url: shownUrl,
        width: imageWidth ?? finalImageWidthCss,
        height: imageHeight ?? finalImageHeightCss,
        base64: imageBase64,
        mimeType: imageMimeType,
        fileSaved: results.fileSaved === true,
        filename: results.filename,
        fullPath: results.fullPath,
        downloadId: results.downloadId,
        saveError: results.saveError,
      }),
      isError: false,
    };
  }

  /**
   * Log information
   */
  private logInfo(message: string) {
    console.log(`[Screenshot Tool] ${message}`);
  }

  /**
   * Capture specific element
   */
  async _captureElement(
    options: ScreenshotToolParams,
    pageDpr: number,
    page: PageAccess,
  ): Promise<string> {
    const getElementDetails = () =>
      page.ask({
        action: TOOL_MESSAGE_TYPES.SCREENSHOT_GET_ELEMENT_DETAILS,
        selector: options.selector,
      });
    // The first answer has scrolled to the element, which can move it once more.
    let elementDetails = await getElementDetails();
    if (page.settle) {
      await page.settle();
      elementDetails = await getElementDetails();
    }

    const dpr = elementDetails.devicePixelRatio || pageDpr || 1;

    // Element rect is viewport-relative, in CSS pixels
    // The capture is in physical pixels
    const cropRectPx = {
      x: elementDetails.rect.x * dpr,
      y: elementDetails.rect.y * dpr,
      width: elementDetails.rect.width * dpr,
      height: elementDetails.rect.height * dpr,
    };

    // Small delay to ensure element is fully rendered after scrollIntoView
    await new Promise((resolve) => setTimeout(resolve, SCREENSHOT_CONSTANTS.SCRIPT_INIT_DELAY));

    const visibleCaptureDataUrl = await page.shoot();
    if (!visibleCaptureDataUrl) {
      throw new Error('Failed to capture visible tab for element cropping');
    }

    const croppedCanvas = await cropAndResizeImage(
      visibleCaptureDataUrl,
      cropRectPx,
      dpr,
      options.width, // Target output width in CSS pixels
      options.height, // Target output height in CSS pixels
    );
    return canvasToDataURL(croppedCanvas);
  }

  /**
   * Capture full page
   */
  async _captureFullPage(
    options: ScreenshotToolParams,
    initialPageDetails: any,
    page: PageAccess,
  ): Promise<string> {
    const dpr = initialPageDetails.devicePixelRatio;
    const totalWidthCss = options.width || initialPageDetails.totalWidth; // Use option width if provided
    const totalHeightCss = initialPageDetails.totalHeight; // Full page always uses actual height

    // Apply maximum height limit for infinite scroll pages
    const maxHeightPx = options.maxHeight || SCREENSHOT_CONSTANTS.MAX_CAPTURE_HEIGHT_PX;
    const limitedHeightCss = Math.min(totalHeightCss, maxHeightPx / dpr);

    const totalWidthPx = totalWidthCss * dpr;
    const totalHeightPx = limitedHeightCss * dpr;

    // Viewport dimensions (CSS pixels) - logged for debugging
    this.logInfo(
      `Viewport size: ${initialPageDetails.viewportWidth}x${initialPageDetails.viewportHeight} CSS pixels`,
    );
    this.logInfo(
      `Page dimensions: ${totalWidthCss}x${totalHeightCss} CSS pixels (limited to ${limitedHeightCss} height)`,
    );

    const viewportHeightCss = initialPageDetails.viewportHeight;

    const capturedParts = [];
    let currentScrollYCss = 0;
    let capturedHeightPx = 0;
    let partIndex = 0;
    // The first part is the top of the page, wherever the page stands now.
    let inPlace =
      initialPageDetails.currentScrollX === 0 && initialPageDetails.currentScrollY === 0;

    while (capturedHeightPx < totalHeightPx && partIndex < SCREENSHOT_CONSTANTS.MAX_CAPTURE_PARTS) {
      this.logInfo(
        `Capturing part ${partIndex + 1}... (${Math.round((capturedHeightPx / totalHeightPx) * 100)}%)`,
      );

      if (!inPlace) {
        const scrollResp = await page.ask({
          action: TOOL_MESSAGE_TYPES.SCREENSHOT_SCROLL_PAGE,
          x: 0,
          y: currentScrollYCss,
          scrollDelay: SCREENSHOT_CONSTANTS.SCROLL_DELAY_MS,
        });
        // Update currentScrollYCss based on actual scroll achieved
        currentScrollYCss = scrollResp.newScrollY;
        await page.settle?.();
      }
      inPlace = false;

      // Ensure rendering after scroll
      await new Promise((resolve) =>
        setTimeout(resolve, SCREENSHOT_CONSTANTS.CAPTURE_STITCH_DELAY_MS),
      );

      const dataUrl = await page.shoot();
      if (!dataUrl) throw new Error('The capture was empty during full page capture');

      const yOffsetPx = currentScrollYCss * dpr;
      capturedParts.push({ dataUrl, y: yOffsetPx });

      const imgForHeight = await createImageBitmapFromUrl(dataUrl); // To get actual captured height
      const lastPartEffectiveHeightPx = Math.min(imgForHeight.height, totalHeightPx - yOffsetPx);

      capturedHeightPx = yOffsetPx + lastPartEffectiveHeightPx;

      if (capturedHeightPx >= totalHeightPx - SCREENSHOT_CONSTANTS.PIXEL_TOLERANCE) break;

      currentScrollYCss += viewportHeightCss;
      // Prevent overscrolling past the document height for the next scroll command
      if (
        currentScrollYCss > totalHeightCss - viewportHeightCss &&
        currentScrollYCss < totalHeightCss
      ) {
        currentScrollYCss = totalHeightCss - viewportHeightCss;
      }
      partIndex++;
    }

    // Check if we hit any limits
    if (partIndex >= SCREENSHOT_CONSTANTS.MAX_CAPTURE_PARTS) {
      this.logInfo(
        `Reached maximum number of capture parts (${SCREENSHOT_CONSTANTS.MAX_CAPTURE_PARTS}). This may be an infinite scroll page.`,
      );
    }
    if (totalHeightCss > limitedHeightCss) {
      this.logInfo(
        `Page height (${totalHeightCss}px) exceeds maximum capture height (${maxHeightPx / dpr}px). Capturing limited portion.`,
      );
    }

    this.logInfo('Stitching image...');
    const finalCanvas = await stitchImages(capturedParts, totalWidthPx, totalHeightPx);

    // If user specified width but not height (or vice versa for full page), resize maintaining aspect ratio
    let outputCanvas = finalCanvas;
    if (options.width && !options.height) {
      const targetWidthPx = options.width * dpr;
      const aspectRatio = finalCanvas.height / finalCanvas.width;
      const targetHeightPx = targetWidthPx * aspectRatio;
      outputCanvas = new OffscreenCanvas(targetWidthPx, targetHeightPx);
      const ctx = outputCanvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(finalCanvas, 0, 0, targetWidthPx, targetHeightPx);
      }
    } else if (options.height && !options.width) {
      const targetHeightPx = options.height * dpr;
      const aspectRatio = finalCanvas.width / finalCanvas.height;
      const targetWidthPx = targetHeightPx * aspectRatio;
      outputCanvas = new OffscreenCanvas(targetWidthPx, targetHeightPx);
      const ctx = outputCanvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(finalCanvas, 0, 0, targetWidthPx, targetHeightPx);
      }
    } else if (options.width && options.height) {
      // Both specified, direct resize
      const targetWidthPx = options.width * dpr;
      const targetHeightPx = options.height * dpr;
      outputCanvas = new OffscreenCanvas(targetWidthPx, targetHeightPx);
      const ctx = outputCanvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(finalCanvas, 0, 0, targetWidthPx, targetHeightPx);
      }
    }

    return canvasToDataURL(outputCanvas);
  }
}

export const screenshotTool = new ScreenshotTool();
