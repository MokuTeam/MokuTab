import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TOOL_NAMES, TOOL_SCHEMAS } from '@mokuhub/mokutab-shared';

const resolveElement = vi.fn();
const snapshotSendCommand = vi.fn();

vi.mock('@/entrypoints/background/tools/browser/snapshot/element-actions', () => ({
  resolveElement: (...args: unknown[]) => resolveElement(...args),
}));
vi.mock('@/entrypoints/background/tools/browser/snapshot/debugger-session', () => ({
  sendCommand: (...args: unknown[]) => snapshotSendCommand(...args),
}));

import { fileUploadTool } from '@/entrypoints/background/tools/browser/file-upload';

function text(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((block) => block.text ?? '').join('\n');
}

describe('chrome_upload_file by uid', () => {
  beforeEach(() => {
    resolveElement.mockReset();
    snapshotSendCommand.mockReset();
    (chrome.tabs.get as any) = vi.fn().mockResolvedValue({ id: 3, windowId: 1, active: true });
  });

  it('serves uid next to selector, neither required', () => {
    const schema = TOOL_SCHEMAS.find((tool) => tool.name === TOOL_NAMES.BROWSER.FILE_UPLOAD);
    const props = schema?.inputSchema.properties as Record<string, any>;
    expect(props.uid).toMatchObject({ type: 'number' });
    expect(schema?.inputSchema.required).toEqual([]);
  });

  it('refuses a call with neither selector nor uid', async () => {
    const result = await fileUploadTool.execute({ tabId: 3, filePath: 'C:/x.pdf' } as any);
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/selector or uid/);
  });

  it('sets the files on the snapshot element through the snapshot session', async () => {
    resolveElement.mockResolvedValue({ uid: 12, backendNodeId: 99, objectId: 'obj-12' });
    snapshotSendCommand.mockImplementation(async (_tab: number, method: string) => {
      if (method === 'DOM.describeNode') return { node: { nodeName: 'INPUT' } };
      if (method === 'Runtime.callFunctionOn') return { result: { value: 'file' } };
      return {};
    });

    const result = await fileUploadTool.execute({ tabId: 3, uid: 12, filePath: 'C:/x.pdf' });

    expect(result.isError).toBe(false);
    expect(resolveElement).toHaveBeenCalledWith(3, 12);
    expect(snapshotSendCommand).toHaveBeenCalledWith(3, 'DOM.setFileInputFiles', {
      objectId: 'obj-12',
      files: ['C:/x.pdf'],
    });
    expect(JSON.parse(text(result))).toMatchObject({ success: true, uid: 12, fileCount: 1 });
  });

  it('refuses a uid that is not a file input and sets nothing', async () => {
    resolveElement.mockResolvedValue({ uid: 7, backendNodeId: 70, objectId: 'obj-7' });
    snapshotSendCommand.mockImplementation(async (_tab: number, method: string) => {
      if (method === 'DOM.describeNode') return { node: { nodeName: 'INPUT' } };
      if (method === 'Runtime.callFunctionOn') return { result: { value: 'text' } };
      return {};
    });

    const result = await fileUploadTool.execute({ tabId: 3, uid: 7, filePath: 'C:/x.pdf' });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/not a file input/);
    const methods = snapshotSendCommand.mock.calls.map((call) => call[1]);
    expect(methods).not.toContain('DOM.setFileInputFiles');
  });
});
