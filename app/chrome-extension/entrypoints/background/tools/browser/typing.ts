// Keep the original value inside the isolated world, even for password inputs.
// A unique key pairs the two injections. Expire it if the worker goes away.
function checkFieldInPage(key: string, finish: boolean): boolean | null {
  const scope = globalThis as unknown as Record<string, () => boolean | null>;
  if (finish) {
    const check = scope[key];
    return check?.() ?? null;
  }
  let field = document.activeElement;
  while (field) {
    if (field.shadowRoot?.activeElement) field = field.shadowRoot.activeElement;
    else if (field.tagName === 'IFRAME' || field.tagName === 'FRAME') {
      field = (field as HTMLIFrameElement).contentDocument?.activeElement ?? null;
    } else break;
  }
  if (!field) return null;
  const element = field as HTMLElement;
  const read = () => {
    if (element.tagName === 'INPUT' || element.tagName === 'TEXTAREA')
      return (element as HTMLInputElement).value;
    return element.isContentEditable ? element.textContent : null;
  };
  const before = read();
  const view = element.ownerDocument.defaultView;
  if (!view) return null;

  // Editors can clear the input, render later or keep their own selection.
  // Capture before page handlers stop propagation, but inspect cancellation
  // only after dispatch, when those handlers have had a chance to run.
  let receivedInput = false;
  const pending: Event[] = [];
  const onInput = () => {
    receivedInput = true;
  };
  const onBeforeInput = (event: Event) => {
    pending.push(event);
  };
  view.addEventListener('input', onInput, true);
  view.addEventListener('beforeinput', onBeforeInput, true);
  const cleanup = () => {
    view.removeEventListener('input', onInput, true);
    view.removeEventListener('beforeinput', onBeforeInput, true);
    delete scope[key];
  };
  const timer = setTimeout(cleanup, 5000);
  scope[key] = () => {
    clearTimeout(timer);
    cleanup();
    if (!element.isConnected) return null;
    const after = read();
    if (before !== null && after !== null && before !== after) return true;
    if (receivedInput || pending.some((event) => event.defaultPrevented)) return null;
    return false;
  };
  return true;
}

export async function verifyInsertion(tabId: number, insert: () => Promise<void>) {
  const key = crypto.randomUUID();
  const probe = async (finish: boolean) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const injection = chrome.scripting.executeScript({
        target: { tabId },
        world: 'ISOLATED',
        injectImmediately: true,
        func: checkFieldInPage,
        args: [key, finish],
      });
      const frames = await Promise.race([
        injection,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 250);
        }),
      ]);
      return frames?.[0]?.result ?? null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  const started = await probe(false);
  let changed: boolean | null = null;
  try {
    await insert();
  } finally {
    if (started) changed = await probe(true);
  }
  return changed;
}
