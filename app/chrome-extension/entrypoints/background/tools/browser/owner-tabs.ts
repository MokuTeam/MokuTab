import { createErrorResponse, type ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from '@mokuhub/mokutab-shared';
import {
  closeOwnerSet,
  gatherOwnerSets,
  listOwnerTabs,
  noteOwnerTab,
  openOwnerTabs,
} from '../../owner-tabs';
import { HELD_BY_PERSON_CODE, heldByPersonToolResult } from '../../held-tabs';

/**
 * chrome_owner_tabs: tabs for the human owner, outside any agent session.
 * The reply carries no opened_tab_ids, so the bridge neither tracks these tabs
 * nor lets tab hygiene or a session close touch them.
 */
class OwnerTabsTool extends BaseBrowserToolExecutor {
  name = TOOL_NAMES.BROWSER.OWNER_TABS;

  async execute(args: any): Promise<ToolResult> {
    try {
      let body: unknown;
      switch (args?.action) {
        case 'open':
        case 'add':
          body = await openOwnerTabs(args, args.action);
          break;
        case 'note':
          body = await noteOwnerTab(args);
          break;
        case 'list':
          body = await listOwnerTabs(args);
          break;
        case 'close':
          body = await closeOwnerSet(args);
          break;
        case 'gather':
          body = await gatherOwnerSets();
          break;
        default:
          return createErrorResponse(
            "action must be 'open', 'add', 'note', 'list', 'close' or 'gather'.",
          );
      }
      return { content: [{ type: 'text', text: JSON.stringify(body) }], isError: false };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes(HELD_BY_PERSON_CODE)) {
        try {
          const parsed = JSON.parse(msg);
          if (parsed?.error?.code === HELD_BY_PERSON_CODE) {
            return heldByPersonToolResult();
          }
        } catch {
          // Not structured JSON; fall through to standard error formatting.
        }
      }
      return createErrorResponse(msg);
    }
  }
}

export const ownerTabsTool = new OwnerTabsTool();
