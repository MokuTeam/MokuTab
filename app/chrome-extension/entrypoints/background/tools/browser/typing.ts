// Keep the original value inside the isolated world, even for password inputs.
// A unique key pairs the two injections. Expire it if the worker goes away.
function checkFieldInPage(key: string, finish: boolean): boolean | null {
  const scope = globalThis as unknown as Record<string, () => boolean | null>;
  if (finish) {
    const check = scope[key];
    return check?.() ?? null;
  }
  // Closed shadow roots are visible to extensions only.
  const shadow = (host: Element) => {
    try {
      return chrome.dom.openOrClosedShadowRoot(host as HTMLElement) as ShadowRoot | null;
    } catch {
      return host.shadowRoot;
    }
  };
  let field = document.activeElement;
  while (field) {
    const inner = shadow(field)?.activeElement;
    if (inner) field = inner;
    else if (/^I?FRAME$/i.test(field.tagName)) {
      field = (field as HTMLIFrameElement).contentDocument?.activeElement ?? null;
    } else break;
  }
  if (!field) return null;
  const element = field as HTMLElement;
  // XHTML pages give tag names in lower case.
  const tag = element.tagName.toUpperCase();
  const editContext = !!(element as HTMLElement & { editContext?: unknown }).editContext;
  // The caret can stay in a field that lost the focus, and the text would go there.
  const takesText =
    tag === 'INPUT'
      ? !/^(button|checkbox|color|file|image|radio|range|reset|submit)$/.test(
          (element as HTMLInputElement).type,
        )
      : /^(TEXTAREA|EMBED|OBJECT)$/.test(tag) ||
        element.isContentEditable ||
        element.ownerDocument.designMode === 'on' ||
        editContext;
  if (!takesText) return false;
  const read = () => {
    if (tag === 'INPUT' || tag === 'TEXTAREA') return (element as HTMLInputElement).value;
    return element.isContentEditable ? element.textContent : null;
  };
  // An EditContext gets the text without an input event and draws it elsewhere.
  const before = editContext ? null : read();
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
    if (before === null || receivedInput || pending.some((event) => event.defaultPrevented))
      return null;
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
  if (started === false) return false;
  let changed: boolean | null = null;
  try {
    await insert();
  } finally {
    if (started) changed = await probe(true);
  }
  return changed;
}
