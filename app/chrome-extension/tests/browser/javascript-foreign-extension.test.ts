import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A tab on another extension's page (a password manager prompt, say) gets a
 * named error, not the cdp_error Chrome's attach would end in.
 */
const cdp = vi.hoisted(() => ({ calls: [] as string[], failWith: '', attachFails: '' }));

vi.mock('@/utils/cdp-session-manager', () => ({
  cdpSessionManager: {
    withSession: (_tabId: number, _owner: string, fn: () => Promise<unknown>) => {
      if (cdp.attachFails) throw new Error(cdp.attachFails);
      return fn();
    },
    sendCommand: async (_tabId: number, method: string) => {
      cdp.calls.push(method);
      if (cdp.failWith) throw new Error(cdp.failWith);
      return { result: { type: 'number', value: 1 } };
    },
  },
}));

vi.mock('@/entrypoints/background/tools/browser/snapshot/element-actions', () => ({
  resolveElement: async () => {
    throw new Error(cdp.failWith || 'no such uid');
  },
}));

import {
  isForeignExtensionUrl,
  javascriptTool,
} from '@/entrypoints/background/tools/browser/javascript';

const chromeAny = globalThis.chrome as any;
const payloadOf = (result: any) => JSON.parse(result.content[0].text);

beforeEach(() => {
  cdp.calls = [];
  cdp.failWith = '';
  cdp.attachFails = '';
  chromeAny.runtime = { ...chromeAny.runtime, id: 'ownextensionid' };
});

describe('chrome_javascript on another extension page', () => {
  it('names the state and attaches nothing when the tab is on a foreign extension URL', async () => {
    chromeAny.tabs.get.mockImplementation(async (id: number) => ({
      id,
      url: 'chrome-extension://otherextensionid/prompt.html?q=abc',
    }));
    const result = await javascriptTool.execute({ code: 'return 1', tabId: 7 });
    const payload = payloadOf(result);
    expect(result.isError).toBe(true);
    expect(payload.success).toBe(false);
    expect(payload.error.kind).toBe('foreign_extension_page');
    expect(payload.error.details.url).toBe('chrome-extension://otherextensionid/prompt.html');
    expect(cdp.calls).toEqual([]);
  });

  it('maps the CDP error when the tab moved after the URL check', async () => {
    chromeAny.tabs.get.mockImplementation(async (id: number) => ({
      id,
      url: 'https://example.com/',
    }));
    cdp.failWith = 'Cannot access a chrome-extension:// URL of different extension';
    const payload = payloadOf(await javascriptTool.execute({ code: 'return 1', tabId: 7 }));
    expect(payload.error.kind).toBe('foreign_extension_page');
  });

  it('maps the error raised while resolving snapshot uids', async () => {
    chromeAny.tabs.get.mockImplementation(async (id: number) => ({
      id,
      url: 'https://example.com/',
    }));
    cdp.failWith = 'Cannot access a chrome-extension:// URL of different extension';
    const payload = payloadOf(
      await javascriptTool.execute({ code: 'return 1', tabId: 7, uids: [1] }),
    );
    expect(payload.error.kind).toBe('foreign_extension_page');
  });

  it('does not answer a job poll with the precheck', async () => {
    chromeAny.tabs.get.mockImplementation(async (id: number) => ({
      id,
      url: 'chrome-extension://otherextensionid/prompt.html',
    }));
    const payload = payloadOf(await javascriptTool.execute({ job_id: 'nope', tabId: 7 }));
    expect(payload.error?.kind).not.toBe('foreign_extension_page');
  });

  describe('a job poll after the tab moved to a foreign extension page', () => {
    const FOREIGN = 'Cannot access a chrome-extension:// URL of different extension';
    const startJob = async () => {
      chromeAny.tabs.get.mockImplementation(async (id: number) => ({
        id,
        url: 'https://example.com/login',
      }));
      const started = payloadOf(
        await javascriptTool.execute({ code: 'submitLogin()', tabId: 7, async_job: true }),
      );
      expect(started.job_id).toMatch(/^job_/);
      return started.job_id as string;
    };
    const moveToForeignPage = () =>
      chromeAny.tabs.get.mockImplementation(async (id: number) => ({
        id,
        url: 'chrome-extension://otherextensionid/prompt.html',
      }));

    it('says the outcome is unknown (state lost), not that nothing was run, when the probe fails', async () => {
      const jobId = await startJob();
      moveToForeignPage();
      cdp.failWith = FOREIGN;
      const payload = payloadOf(await javascriptTool.execute({ tabId: 7, job_id: jobId }));
      expect(payload.state).toBe('lost');
      expect(payload.error.kind).toBe('foreign_extension_page');
      expect(payload.error.message).not.toMatch(/Nothing was run/i);
      expect(payload.error.message).toMatch(/outcome is unknown/i);
      expect(payload.error.message).toMatch(/before running the code again/i);
    });

    it('does the same when the debugger attach itself throws', async () => {
      const jobId = await startJob();
      moveToForeignPage();
      cdp.attachFails = FOREIGN;
      const payload = payloadOf(await javascriptTool.execute({ tabId: 7, job_id: jobId }));
      expect(payload.state).toBe('lost');
      expect(payload.error.kind).toBe('foreign_extension_page');
      expect(payload.error.message).not.toMatch(/Nothing was run/i);
    });

    it('forgets the job: a second poll says it is unknown, not lost again', async () => {
      const jobId = await startJob();
      moveToForeignPage();
      cdp.attachFails = FOREIGN;
      await javascriptTool.execute({ tabId: 7, job_id: jobId });
      cdp.attachFails = '';
      cdp.failWith = '';
      const again = payloadOf(await javascriptTool.execute({ tabId: 7, job_id: jobId }));
      expect(again.state).not.toBe('lost');
      expect(again.error.message).toMatch(/Unknown job_id/);
    });

    it('without a job record the error stays foreign_extension_page but never claims nothing ran', async () => {
      moveToForeignPage();
      cdp.attachFails = FOREIGN;
      const payload = payloadOf(await javascriptTool.execute({ tabId: 7, job_id: 'job_unknown' }));
      expect(payload.state).not.toBe('lost');
      expect(payload.error.kind).toBe('foreign_extension_page');
      expect(payload.error.message).not.toMatch(/Nothing was run/i);
    });

    it('the start path still says nothing was run', async () => {
      moveToForeignPage();
      const payload = payloadOf(await javascriptTool.execute({ code: 'return 1', tabId: 7 }));
      expect(payload.error.message).toMatch(/Nothing was run/);
    });
  });

  it('keeps cdp_error for any other CDP failure', async () => {
    chromeAny.tabs.get.mockImplementation(async (id: number) => ({
      id,
      url: 'https://example.com/',
    }));
    cdp.failWith = 'Target closed';
    const payload = payloadOf(await javascriptTool.execute({ code: 'return 1', tabId: 7 }));
    expect(payload.error.kind).toBe('cdp_error');
  });

  it('runs normally on a regular page', async () => {
    chromeAny.tabs.get.mockImplementation(async (id: number) => ({
      id,
      url: 'https://example.com/',
    }));
    const payload = payloadOf(await javascriptTool.execute({ code: 'return 1', tabId: 7 }));
    expect(payload.success).toBe(true);
  });

  it('tells own and foreign extension URLs apart', () => {
    expect(isForeignExtensionUrl('chrome-extension://ownextensionid/popup.html')).toBe(false);
    expect(isForeignExtensionUrl('chrome-extension://otherextensionid/x.html')).toBe(true);
    expect(isForeignExtensionUrl('https://example.com/')).toBe(false);
    expect(isForeignExtensionUrl(undefined)).toBe(false);
  });
});
