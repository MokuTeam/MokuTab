export enum NativeMessageType {
  START = 'start',
  STARTED = 'started',
  STOP = 'stop',
  STOPPED = 'stopped',
  PING = 'ping',
  PONG = 'pong',
  ERROR = 'error',
  CALL_TOOL = 'call_tool',
  CALL_TOOL_RESPONSE = 'call_tool_response',
  // Additional message types used in Chrome extension
  SERVER_STARTED = 'server_started',
  SERVER_STOPPED = 'server_stopped',
  ERROR_FROM_NATIVE_HOST = 'error_from_native_host',
  CONNECT_NATIVE = 'connectNative',
  ENSURE_NATIVE = 'ensure_native',
  PING_NATIVE = 'ping_native',
  DISCONNECT_NATIVE = 'disconnect_native',
  // Bridge -> extension developer requests (chrome_reload_extension)
  DEV_EXTENSION_INFO = 'dev_extension_info',
  DEV_RELOAD_EXTENSION = 'dev_reload_extension',
  // Bridge -> extension: tabs for chrome_lease_tab / chrome_release_tab
  AGENT_TAB_OPEN = 'agent_tab_open',
  AGENT_TAB_CLOSE = 'agent_tab_close',
  // The lease ended with the tab left open: the tab is the person's again, so
  // the extension unregisters it and disarms its beforeunload guard. An older
  // extension answers "unknown request type", which the bridge ignores.
  AGENT_TAB_RELEASE = 'agent_tab_release',
  // Bridge -> extension: put tabs into a named Chrome tab group (chrome_session_tabs)
  AGENT_TAB_GROUP = 'agent_tab_group',
  // Extension -> bridge: per-profile idle tab auto-close setting (minutes, or
  // null for Off). Sent on connect and whenever the user changes it in the popup.
  TAB_HYGIENE_SET = 'tab_hygiene_set',
  // Bridge -> extension: browser function windows (chrome_fn_run). Tab API
  // only, so they work on pages CDP cannot attach to.
  AGENT_TAB_INFO = 'agent_tab_info',
  AGENT_TAB_NAVIGATE = 'agent_tab_navigate',
  // Focuses an element and dispatches a CDP paste command in a function tab, returning only the new value length.
  AGENT_TAB_PASTE = 'agent_tab_paste',
  // Bridge -> extension: run a chrome_watch_start script in its tabs (one tick)
  WATCH_PROBE = 'watch_probe',
  // Module switch, one per machine, kept in the bridge. Extension -> bridge
  // requests (the popup reads and writes it); bridge -> extension push of the
  // current state on connect and on every change.
  MODULES_GET = 'modules_get',
  MODULES_SET = 'modules_set',
  MODULES_STATE = 'modules_state',
  // Bridge -> extension, NetSuite module: session cookies of one account host
  // and the user of its open tab. Values only ever travel in these messages,
  // never in a tool result.
  NS_COOKIES_READ = 'ns_cookies_read',
  NS_COOKIES_WRITE = 'ns_cookies_write',
  NS_TAB_IDENTITY = 'ns_tab_identity',
  NS_SESSION_PROBE = 'ns_session_probe',
  // Team sharing: log the profile out of one account host (no values in the reply).
  NS_LOGOUT = 'ns_logout',
  // Team sharing, recipient side. Bridge -> extension: import an encrypted entry
  // and erase an account host's cookies. Extension -> bridge: this profile's
  // one-time public key for a take. The values travel only inside the
  // ciphertext the extension itself can open.
  NS_SHARE_IMPORT = 'ns_share_import',
  NS_SHARE_ERASE = 'ns_share_erase',
  NS_SHARE_KEY = 'ns_share_key',
  NS_SHARE_PENDING = 'ns_share_pending',
  NS_SHARE_RETURN = 'ns_share_return',
  NS_SHARE_MARKERS = 'ns_share_markers',
  NS_SHARE_ACK = 'ns_share_ack',
  // Extension -> bridge, NetSuite module transparent mode. Each carries only a
  // host (plus a tab id, a target path or a reason), never a cookie value.
  NS_SESSION_CHANGED = 'ns_session_changed',
  NS_LOGIN_LANDING = 'ns_login_landing',
  NS_ACTIVITY = 'ns_activity',
  NS_SESSION_ENDING = 'ns_session_ending',
  // Extension -> bridge: the popup's NetSuite sessions list and its open action
  // (metadata only; the import happens between the bridge and the extension).
  NS_POPUP_LIST = 'ns_popup_list',
  NS_POPUP_OPEN = 'ns_popup_open',
  // Viewer API phase 2: live stream, input, and takeover between bridge and extension.
  VIEWER_START = 'viewer_start',
  VIEWER_STOP = 'viewer_stop',
  VIEWER_SET_HELD = 'viewer_set_held',
  VIEWER_INPUT = 'viewer_input',
  VIEWER_FRAME = 'viewer_frame',
  VIEWER_META = 'viewer_meta',
  VIEWER_EVENT = 'viewer_event',
  VIEWER_HEARTBEAT = 'viewer_heartbeat',
}

/** One installed module and whether it is on, as the bridge reports it. */
export interface ModuleStateEntry {
  id: string;
  title: string;
  enabled: boolean;
  /** Optional module-specific read-only settings pushed from the bridge. */
  settings?: Record<string, unknown>;
}

/** Payload of MODULES_STATE and the answer to MODULES_GET / MODULES_SET. */
export interface ModulesStatePayload {
  modules: ModuleStateEntry[];
}

/** Payload of TAB_HYGIENE_SET (extension -> bridge, per profile). */
export interface TabHygieneSettingPayload {
  /** Minutes of idleness before closing agent tabs (5 to 1440), or null/0 for Off. */
  idle_close_minutes: number | null;
  /** Random id held in chrome.storage.session so a Chrome restart invalidates old tab ids. */
  browser_run_id?: string;
}

export interface NativeMessage<P = any, E = any> {
  type?: NativeMessageType;
  responseToRequestId?: string;
  payload?: P;
  error?: E;
}

// ============================================================
// Element Picker Types (chrome_request_element_selection)
// ============================================================

/**
 * A single element selection request from the AI.
 */
export interface ElementPickerRequest {
  /**
   * Optional stable request id. If omitted, the extension will generate one.
   */
  id?: string;
  /**
   * Short label shown to the user (e.g., "Login button").
   */
  name: string;
  /**
   * Optional longer instruction shown to the user.
   */
  description?: string;
}

/**
 * Bounding rectangle of a picked element.
 */
export interface PickedElementRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Center point of a picked element.
 */
export interface PickedElementPoint {
  x: number;
  y: number;
}

/**
 * A picked element that can be used with other tools (click, fill, etc.).
 */
export interface PickedElement {
  /**
   * Element ref written into window.__claudeElementMap (frame-local).
   * Can be used directly with chrome_click_element, chrome_fill_or_select, etc.
   */
  ref: string;
  /**
   * Best-effort stable CSS selector.
   */
  selector: string;
  /**
   * Selector type (currently CSS only).
   */
  selectorType: 'css';
  /**
   * Bounding rect in the element's frame viewport coordinates.
   */
  rect: PickedElementRect;
  /**
   * Center point in the element's frame viewport coordinates.
   * Can be used as coordinates for chrome_computer.
   */
  center: PickedElementPoint;
  /**
   * Optional text snippet to help verify the selection.
   */
  text?: string;
  /**
   * Lowercased tag name.
   */
  tagName?: string;
  /**
   * Chrome frameId for iframe targeting.
   * Pass this to chrome_click_element/chrome_fill_or_select for cross-frame support.
   */
  frameId: number;
}

/**
 * Result for a single element selection request.
 */
export interface ElementPickerResultItem {
  /**
   * The request id (matches the input request).
   */
  id: string;
  /**
   * The request name (for reference).
   */
  name: string;
  /**
   * The picked element, or null if not selected.
   */
  element: PickedElement | null;
  /**
   * Error message if selection failed for this request.
   */
  error?: string;
}

/**
 * Result of the chrome_request_element_selection tool.
 */
export interface ElementPickerResult {
  /**
   * True if the user confirmed all selections.
   */
  success: boolean;
  /**
   * Session identifier for this picker session.
   */
  sessionId: string;
  /**
   * Timeout value used for this session.
   */
  timeoutMs: number;
  /**
   * True if the user cancelled the selection.
   */
  cancelled?: boolean;
  /**
   * True if the selection timed out.
   */
  timedOut?: boolean;
  /**
   * List of request IDs that were not selected (for debugging).
   */
  missingRequestIds?: string[];
  /**
   * Results for each requested element.
   */
  results: ElementPickerResultItem[];
}

// ============================================================
// Viewer API Phase 2 (stream, input, takeover)
// ============================================================

export type ViewerFrameSource = 'screencast' | 'screenshot';

export type ViewerMouseButton = 'left' | 'middle' | 'right' | 'none';

export interface ViewerStartPayload {
  tabId: number;
  maxWidth: number;
  maxHeight: number;
  quality: number;
}

export type ViewerStartResult =
  | { ok: true; url: string; title: string; width?: number; height?: number }
  | {
      ok: false;
      code: 'no_tab' | 'tab_closed' | 'debugger_unavailable' | 'profile_gone';
      message: string;
    };

export interface ViewerStopPayload {
  tabId: number;
}

export interface ViewerSetHeldPayload {
  tabId: number;
  held: boolean;
}

export type ViewerInputPayload =
  | {
      tabId: number;
      type: 'mouse';
      action: 'down' | 'up' | 'move';
      x: number;
      y: number;
      button?: ViewerMouseButton;
      click_count?: number;
      modifiers?: number;
    }
  | {
      tabId: number;
      type: 'wheel';
      x: number;
      y: number;
      delta_x: number;
      delta_y: number;
      modifiers?: number;
    }
  | {
      tabId: number;
      type: 'key';
      action: 'down' | 'up';
      key: string;
      code?: string;
      text?: string;
      key_code?: number;
      modifiers?: number;
    }
  | {
      tabId: number;
      type: 'text';
      text: string;
    };

export interface ViewerFramePayload {
  tabId: number;
  data: string;
  width: number;
  height: number;
  device_scale: number;
  viewport_width: number;
  viewport_height: number;
  page_scale_factor: number;
  offset_top: number;
  ts: number;
  source: ViewerFrameSource;
}

export interface ViewerMetaPayload {
  tabId: number;
  url: string;
  title: string;
  width?: number;
  height?: number;
}

export interface ViewerEventPayload {
  tabId: number;
  code: 'tab_closed' | 'debugger_unavailable';
  message: string;
}

export interface ViewerHeartbeatPayload {
  tabId: number;
}
