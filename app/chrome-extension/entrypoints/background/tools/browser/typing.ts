// Keep the original value inside the isolated world, even for password inputs.
// A unique key pairs the two injections. Expire it if the worker goes away.
function checkFieldInPage(key: string, finish: boolean): boolean | null {
  const scope = globalThis as unknown as Record<string, () => boolean | null>;
  if (finish) {
    const check = scope[key];
    delete scope[key];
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
  const timer = setTimeout(() => delete scope[key], 30000);
  scope[key] = () => {
    clearTimeout(timer);
    if (!element.isConnected) return null;
    if (before === null) return false;
    const after = read();
    return after === null ? null : before !== after;
  };
  return true;
}

export async function verifyInsertion(tabId: number, insert: () => Promise<void>) {
  const key = crypto.randomUUID();
  const probe = async (finish: boolean) => {
    try {
      const [frame] = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'ISOLATED',
        func: checkFieldInPage,
        args: [key, finish],
      });
      return frame?.result ?? null;
    } catch {
      return null;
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
