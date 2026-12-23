import { beforeEach, describe, expect, it, vi } from 'vitest';

// Compression needs a real canvas; what is saved where does not depend on it.
vi.mock('@/utils/image-utils', () => ({
  compressImage: async () => ({
    dataUrl: 'data:image/jpeg;base64,AAEC',
    mimeType: 'image/jpeg',
    width: 700,
    height: 420,
  }),
}));

import { screenshotTool } from '@/entrypoints/background/tools/browser/screenshot';

const chromeAny = globalThis.chrome as any;
const TAB = 41;

async function capture(args: Record<string, unknown>) {
  const result = await screenshotTool.execute({ name: 's', tabId: TAB, ...args } as any);
  const blocks = result.content as Array<{ type: string; text?: string }>;
  return {
    image: blocks.some((block) => block.type === 'image'),
    meta: JSON.parse(blocks.find((block) => block.type === 'text')!.text!),
  };
}

beforeEach(() => {
  chromeAny.tabs.get = vi.fn().mockResolvedValue({
    id: TAB,
    windowId: 1,
    active: false,
    url: 'https://example.com/',
  });
  chromeAny.debugger.getTargets = vi.fn().mockResolvedValue([]);
  chromeAny.debugger.attach = vi.fn().mockResolvedValue(undefined);
  chromeAny.debugger.detach = vi.fn().mockResolvedValue(undefined);
  chromeAny.debugger.sendCommand = vi.fn(async (_target: unknown, method: string) =>
    method === 'Page.captureScreenshot' ? { data: 'AAEC' } : {},
  );
  chromeAny.downloads = {
    download: vi.fn().mockResolvedValue(12),
    search: vi.fn().mockResolvedValue([{ id: 12, filename: '/home/me/Downloads/s.png' }]),
  };
});

describe('chrome_screenshot and the Downloads folder', () => {
  it('writes no download when the image comes back in the reply', async () => {
    const { image, meta } = await capture({ storeBase64: true });
    expect(image).toBe(true);
    expect(meta).toMatchObject({ image_returned: true, fileSaved: false });
    expect(chromeAny.downloads.download).not.toHaveBeenCalled();
  });

  it('still saves the PNG when nothing else carries the image', async () => {
    const { image, meta } = await capture({});
    expect(image).toBe(false);
    expect(meta).toMatchObject({ fileSaved: true, fullPath: '/home/me/Downloads/s.png' });
  });

  it('saves the PNG when storeBase64 is not a real true, which returns no image', async () => {
    for (const storeBase64 of ['true', 1]) {
      const { image, meta } = await capture({ storeBase64 });
      expect(image).toBe(false);
      expect(meta.fileSaved).toBe(true);
    }
  });

  it('does what savePng says when it is given', async () => {
    expect((await capture({ storeBase64: true, savePng: true })).meta.fileSaved).toBe(true);
    chromeAny.downloads.download.mockClear();
    expect((await capture({ savePng: false })).meta.fileSaved).toBe(false);
    expect(chromeAny.downloads.download).not.toHaveBeenCalled();
  });
});
