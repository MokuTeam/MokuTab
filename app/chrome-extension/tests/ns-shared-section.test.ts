import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, nextTick, type App } from 'vue';
import NsSharedSection from '@/entrypoints/popup/components/NsSharedSection.vue';

/** The popup's "Shared with you" section, mounted for real with a fake background. */
const TAKE = 'take-0000000001';
const mounted: Array<{ app: App; el: HTMLElement }> = [];
let sent: any[];
let answers: Record<string, any>;

async function mountSection() {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const app = createApp(NsSharedSection);
  app.mount(el);
  mounted.push({ app, el });
  await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0));
  await nextTick();
  await nextTick();
  return el;
}

beforeEach(() => {
  sent = [];
  answers = {
    ns_share_list: {
      ok: true,
      pending: [{ take_id: TAKE, grant_id: 'g', account: '1234567', user: 'u@example.com' }],
      borrowed: [
        { account: '7654321', user: 'b@example.com', grant_id: 'g2', take_ids: [], gen: 1 },
      ],
    },
    ns_share_key: { ok: true, code: '1234 5678' },
    ns_share_return: { ok: true, erased: 'yes', reported: true },
  };
  (globalThis as any).chrome = {
    ...(globalThis as any).chrome,
    runtime: {
      ...((globalThis as any).chrome?.runtime ?? {}),
      sendMessage: vi.fn(async (message: any) => {
        sent.push(message);
        return answers[message.type];
      }),
    },
  };
});

afterEach(() => {
  for (const { app, el } of mounted.splice(0)) {
    app.unmount();
    el.remove();
  }
});

describe('NsSharedSection', () => {
  it('lists offered and borrowed sessions and shows no code before a click', async () => {
    const el = await mountSection();
    expect(el.textContent).toContain('1234567');
    expect(el.textContent).toContain('u@example.com');
    expect(el.textContent).toContain('7654321');
    expect(el.querySelector('[data-testid="share-code"]')).toBeNull();
    expect(sent.some((m) => m.type === 'ns_share_key')).toBe(false);
  });

  it('a click asks for one key and shows its code, without a copy button', async () => {
    const el = await mountSection();
    (el.querySelector('.ns-shared-button') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(el.querySelector('[data-testid="share-code"]')).not.toBeNull());
    expect(el.querySelector('[data-testid="share-code"]')!.textContent).toBe('1234 5678');
    expect(sent.filter((m) => m.type === 'ns_share_key')).toEqual([
      { type: 'ns_share_key', take_id: TAKE },
    ]);
    expect(
      el.querySelector('[data-testid="share-code"]')!.parentElement!.querySelector('button'),
    ).toBeNull();
  });

  it('a failed key says so and shows no code', async () => {
    answers.ns_share_key = { ok: false, code: 'store_unreachable' };
    const el = await mountSection();
    (el.querySelector('.ns-shared-button') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(el.querySelector('[role="alert"]')).not.toBeNull());
    expect(el.querySelector('[data-testid="share-code"]')).toBeNull();
  });

  it('return asks for the account and reports the outcome', async () => {
    const el = await mountSection();
    const buttons = el.querySelectorAll('.ns-shared-button');
    (buttons[buttons.length - 1] as HTMLButtonElement).click();
    await vi.waitFor(() => expect(sent.some((m) => m.type === 'ns_share_return')).toBe(true));
    expect(sent.find((m) => m.type === 'ns_share_return')).toEqual({
      type: 'ns_share_return',
      account: '7654321',
    });
    await vi.waitFor(() => expect(el.querySelector('[role="status"]')).not.toBeNull());
  });

  it('a code goes when its take is no longer offered', async () => {
    const el = await mountSection();
    (el.querySelector('.ns-shared-button') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(el.querySelector('[data-testid="share-code"]')).not.toBeNull());
    answers.ns_share_list = {
      ok: true,
      pending: [],
      borrowed: [
        { account: '7654321', user: 'b@example.com', grant_id: 'g2', take_ids: [], gen: 1 },
      ],
    };
    // Giving a session back refreshes the list at once.
    const buttons = el.querySelectorAll('.ns-shared-button');
    (buttons[buttons.length - 1] as HTMLButtonElement).click();
    await vi.waitFor(() => expect(el.querySelector('[data-testid="share-code"]')).toBeNull());
  });

  it('erased but not reported is not shown as done', async () => {
    answers.ns_share_return = { ok: true, erased: 'yes', reported: false };
    const el = await mountSection();
    const buttons = el.querySelectorAll('.ns-shared-button');
    (buttons[buttons.length - 1] as HTMLButtonElement).click();
    await vi.waitFor(() => expect(el.querySelector('[role="status"]')).not.toBeNull());
    expect(el.querySelector('[role="status"]')!.textContent).toBe('nsSharedReturnNotReported');
  });

  it('shows nothing when there is nothing offered or borrowed', async () => {
    answers.ns_share_list = { ok: true, pending: [], borrowed: [] };
    const el = await mountSection();
    expect(el.querySelector('section')).toBeNull();
  });
});
