import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOOL_MESSAGE_TYPES } from '@/common/message-types';

const source = readFileSync(
  path.resolve(__dirname, '../../inject-scripts/screenshot-helper.js'),
  'utf8',
);

/** Loads the helper into a page and returns a function that sends it a message. */
function loadHelper(element?: any) {
  let listener: (message: any, sender: any, reply: (value: any) => void) => unknown = () => false;
  const chrome = { runtime: { onMessage: { addListener: (fn: any) => (listener = fn) } } };
  const window: any = { scrollX: 0, scrollY: 0 };
  window.scrollTo = ({ left, top }: { left: number; top: number }) => {
    window.scrollX = left;
    window.scrollY = top;
  };
  // Chrome can call a covered window hidden: the page must not decide by it.
  const document = {
    hidden: true,
    documentElement: { style: { overflow: '' } },
    querySelector: () => element ?? null,
  };
  new Function('window', 'document', 'chrome', source)(window, document, chrome);
  return (message: any) => {
    const reply = vi.fn();
    listener(message, {}, reply);
    return reply;
  };
}

const scroll = {
  action: TOOL_MESSAGE_TYPES.SCREENSHOT_SCROLL_PAGE,
  x: 0,
  y: 600,
  scrollDelay: 350,
};
const scrolled = { success: true, newScrollX: 0, newScrollY: 600 };

describe('screenshot helper in the page', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('answers at once when the extension waits itself', () => {
    const send = loadHelper();
    expect(send({ ...scroll, answerAtOnce: true })).toHaveBeenCalledWith(scrolled);
    expect(
      send({
        action: TOOL_MESSAGE_TYPES.SCREENSHOT_PREPARE_PAGE_FOR_CAPTURE,
        options: {},
        answerAtOnce: true,
      }),
    ).toHaveBeenCalledWith({ success: true });
  });

  it('gives the page time to draw first when the extension does not', () => {
    const reply = loadHelper()({ ...scroll, answerAtOnce: false });
    vi.advanceTimersByTime(349);
    expect(reply).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(reply).toHaveBeenCalledWith(scrolled);
  });

  it('scrolls a list back that it moved to show the element', () => {
    const list: any = { scrollLeft: 0, scrollTop: 120, parentElement: null };
    list.scrollTo = vi.fn(({ left, top }: { left: number; top: number }) => {
      list.scrollLeft = left;
      list.scrollTop = top;
    });
    const box: any = { scrollLeft: 0, scrollTop: 0, scrollTo: vi.fn(), parentElement: list };
    const send = loadHelper({
      parentElement: box,
      scrollIntoView: () => (list.scrollTop = 900),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
    });
    const details = { action: TOOL_MESSAGE_TYPES.SCREENSHOT_GET_ELEMENT_DETAILS, selector: '#x' };

    // A hidden page is asked twice; the second time the list is moved already.
    send({ ...details, answerAtOnce: true });
    send({ ...details, answerAtOnce: true });
    send({
      action: TOOL_MESSAGE_TYPES.SCREENSHOT_RESET_PAGE_AFTER_CAPTURE,
      scrollX: 0,
      scrollY: 0,
    });

    expect(list.scrollTop).toBe(120);
    expect(box.scrollTo).not.toHaveBeenCalled();
  });
});
