import { afterEach, describe, expect, it } from 'vitest';
import { createApp, defineComponent, h, nextTick, ref, type App } from 'vue';
import SettingsSection from '@/entrypoints/popup/components/SettingsSection.vue';

/**
 * The popup's "Never close tabs matching" textarea, mounted for real, with a
 * parent that stores what the textarea emits the way App.vue does.
 */
const mounted: Array<{ app: App; el: HTMLElement }> = [];

function mountSettings(initial: string[] = []) {
  const patterns = ref<string[]>(initial);
  const saved: string[][] = [];
  const el = document.createElement('div');
  document.body.appendChild(el);
  const Parent = defineComponent({
    setup: () => () =>
      h(SettingsSection, {
        open: true,
        port: 12306,
        profileName: 'work',
        tabIdleCloseMinutes: 30,
        tabKeepPatterns: patterns.value,
        showMcpConfig: false,
        mcpConfigJson: '',
        copyLabel: 'Copy',
        'onUpdate:open': () => undefined,
        'onUpdate-tab-keep': (next: string[]) => {
          saved.push(next);
          patterns.value = next;
        },
      }),
  });
  const app = createApp(Parent);
  app.mount(el);
  mounted.push({ app, el });
  const textarea = el.querySelector('#tab-keep-patterns') as HTMLTextAreaElement;
  return { textarea, patterns, saved };
}

/** What the browser does as the user types: the value changes, then an input event. */
async function type(textarea: HTMLTextAreaElement, text: string) {
  textarea.value = text;
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  await nextTick();
}

afterEach(() => {
  while (mounted.length) {
    const { app, el } = mounted.pop()!;
    app.unmount();
    el.remove();
  }
});

describe('the keep list textarea', () => {
  it('takes a second line by typing: "a", Enter, "b"', async () => {
    const { textarea, saved } = mountSettings();
    textarea.focus();
    textarea.dispatchEvent(new Event('focus'));

    await type(textarea, 'mail.example.com/*');
    expect(textarea.value).toBe('mail.example.com/*');
    await type(textarea, 'mail.example.com/*\n');
    // The newline is still there: it is not normalized away under the caret.
    expect(textarea.value).toBe('mail.example.com/*\n');
    await type(textarea, 'mail.example.com/*\ncalendar.example.com/*');
    expect(textarea.value).toBe('mail.example.com/*\ncalendar.example.com/*');

    // Two patterns saved, not one broken one.
    expect(saved[saved.length - 1]).toEqual(['mail.example.com/*', 'calendar.example.com/*']);
  });

  it('keeps a comment line and a trailing space while typing', async () => {
    const { textarea, saved } = mountSettings();
    textarea.dispatchEvent(new Event('focus'));
    await type(textarea, '# inbox');
    expect(textarea.value).toBe('# inbox');
    await type(textarea, '# inbox\nmail.example.com/* ');
    expect(textarea.value).toBe('# inbox\nmail.example.com/* ');
    expect(saved[saved.length - 1]).toEqual(['mail.example.com/*']);
  });

  it('shows the normalized text when the textarea loses focus, and saves it', async () => {
    const { textarea, saved, patterns } = mountSettings();
    textarea.dispatchEvent(new Event('focus'));
    await type(textarea, '# inbox\n\n  mail.example.com/*  \n');
    // Still the user's own text while the field has focus.
    expect(textarea.value).toBe('# inbox\n\n  mail.example.com/*  \n');
    textarea.dispatchEvent(new Event('blur'));
    await nextTick();
    expect(textarea.value).toBe('mail.example.com/*');
    expect(saved[saved.length - 1]).toEqual(['mail.example.com/*']);
    expect(patterns.value).toEqual(['mail.example.com/*']);
  });

  it('follows the saved list when it changes while not focused, not while typing', async () => {
    const { textarea, patterns } = mountSettings(['a.example.com/*']);
    expect(textarea.value).toBe('a.example.com/*');

    patterns.value = ['b.example.com/*', 'c.example.com/*'];
    await nextTick();
    expect(textarea.value).toBe('b.example.com/*\nc.example.com/*');

    textarea.dispatchEvent(new Event('focus'));
    await type(textarea, 'draft in progress\n');
    patterns.value = ['elsewhere.example.com/*'];
    await nextTick();
    expect(textarea.value).toBe('draft in progress\n');
  });

  it('focus and blur without typing save nothing', async () => {
    const { textarea, saved } = mountSettings(['a.example.com/*']);
    textarea.dispatchEvent(new Event('focus'));
    textarea.dispatchEvent(new Event('blur'));
    await nextTick();
    expect(saved).toEqual([]);
    expect(textarea.value).toBe('a.example.com/*');
  });

  it('a list the popup could not read is not overwritten by a click into the field and out', async () => {
    // readTabKeepPatterns answers [] on a storage error: the prop is empty.
    const { textarea, saved } = mountSettings([]);
    textarea.dispatchEvent(new Event('focus'));
    textarea.dispatchEvent(new Event('blur'));
    await nextTick();
    expect(saved).toEqual([]);
  });

  it('after blur a new saved list shows in the field again', async () => {
    const { textarea, patterns } = mountSettings(['a.example.com/*']);
    textarea.dispatchEvent(new Event('focus'));
    await type(textarea, 'draft');
    textarea.dispatchEvent(new Event('blur'));
    await nextTick();
    patterns.value = ['b.example.com/*'];
    await nextTick();
    expect(textarea.value).toBe('b.example.com/*');
  });

  it('a change that arrived while focused shows after a blur without typing', async () => {
    const { textarea, patterns, saved } = mountSettings(['a.example.com/*']);
    textarea.dispatchEvent(new Event('focus'));
    patterns.value = ['b.example.com/*'];
    await nextTick();
    expect(textarea.value).toBe('a.example.com/*');
    textarea.dispatchEvent(new Event('blur'));
    await nextTick();
    expect(textarea.value).toBe('b.example.com/*');
    expect(saved).toEqual([]);
  });

  it('starts with the stored patterns, one per line', () => {
    const { textarea } = mountSettings(['a.example.com/*', 'b.example.com/*']);
    expect(textarea.value).toBe('a.example.com/*\nb.example.com/*');
  });
});
