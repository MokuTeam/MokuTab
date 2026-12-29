/**
 * The coverage check of a click by uid: it refuses only when something else
 * would really get the click.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clickUid, HIT_FN } from '@/entrypoints/background/tools/browser/snapshot/element-actions';
import {
  __resetUidStoreForTest,
  assignUid,
  beginSnapshot,
  getTabUids,
} from '@/entrypoints/background/tools/browser/snapshot/uid-store';

type Hit = { ok: boolean; cover?: string };
const hitTest = (target: Element, hit: unknown): Hit =>
  (new Function(`return (${HIT_FN});`)() as (this: Element, hit: unknown) => Hit).call(target, hit);

/** What Chrome hands the page for a ::before or ::after: not a Node. */
const pseudoOf = (element: Element, type = '::after') => ({ type, element, parent: element });

beforeEach(() => {
  document.body.innerHTML =
    '<div class="wrap"><button id="share"><span class="ripple"></span>Share</button></div>' +
    '<label for="agree"><span class="box"></span>Agree</label><input id="agree" type="checkbox">';
});

describe('HIT_FN with a pseudo-element at the point', () => {
  const share = () => document.getElementById('share')!;

  it('accepts one of the target or of its descendants', () => {
    expect(hitTest(share(), pseudoOf(share())).ok).toBe(true);
    expect(hitTest(share(), pseudoOf(document.querySelector('.ripple')!, '::before')).ok).toBe(
      true,
    );
  });

  it('accepts one inside the label of the target', () => {
    const box = document.querySelector('.box')!;
    expect(hitTest(document.getElementById('agree')!, pseudoOf(box, '::before')).ok).toBe(true);
  });

  it('refuses one of an element around the target and names it', () => {
    const r = hitTest(share(), pseudoOf(document.querySelector('.wrap')!));
    expect(r.ok).toBe(false);
    expect(r.cover).toContain('div.wrap::after');
  });
});

describe('clickUid under a layer that lets clicks through', () => {
  const TAB = 931;

  it('clicks the element: a layer with pointer-events: none covers nothing', async () => {
    __resetUidStoreForTest();
    const state = await getTabUids(TAB);
    beginSnapshot(state, new Map([['F', 'L']]));
    const uid = assignUid(state, 'F', 'L', 30, { role: 'button', name: 'Share' });
    const mouse: string[] = [];
    (chrome as any).debugger.getTargets = vi.fn().mockResolvedValue([]);
    (chrome as any).debugger.attach = vi.fn().mockResolvedValue(undefined);
    (chrome as any).debugger.sendCommand = vi.fn(async (_t: any, method: string, params: any) => {
      if (method === 'Page.getFrameTree')
        return { frameTree: { frame: { id: 'F', loaderId: 'L' } } };
      if (method === 'DOM.resolveNode') return { object: { objectId: `o${params.backendNodeId}` } };
      if (method === 'DOM.getContentQuads') return { quads: [[10, 10, 50, 10, 50, 30, 10, 30]] };
      // Node 99 is the see-through layer above the button (node 30).
      if (method === 'DOM.getNodeForLocation')
        return { backendNodeId: params.ignorePointerEventsNone ? 99 : 30 };
      if (method === 'Input.dispatchMouseEvent') mouse.push(params.type);
      if (method === 'Runtime.callFunctionOn') {
        const src: string = params.functionDeclaration;
        if (src === HIT_FN) return { result: { value: { ok: false, cover: 'div.layer' } } };
        if (src.includes('isConnected')) return { result: { value: true } };
        return { result: { value: { tag: 'BUTTON', role: 'button', name: 'Share' } } };
      }
      return {};
    });
    await expect(clickUid(TAB, uid)).resolves.toContain('clicked');
    expect(mouse).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
  });
});
