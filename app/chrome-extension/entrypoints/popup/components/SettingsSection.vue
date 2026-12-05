<template>
  <section class="settings-card">
    <button
      type="button"
      class="settings-toggle"
      :aria-expanded="open"
      aria-controls="popup-settings-body"
      @click="emit('update:open', !open)"
    >
      <span class="settings-toggle-left">
        <svg
          class="settings-icon"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          aria-hidden="true"
        >
          <path
            d="M6.8 2.2h2.4l.4 1.5c.3.1.6.3.9.5l1.5-.5 1.2 2.1-1.1 1c0 .3.1.5.1.8s0 .5-.1.8l1.1 1-1.2 2.1-1.5-.5c-.3.2-.6.4-.9.5l-.4 1.5H6.8l-.4-1.5a4.6 4.6 0 0 1-.9-.5l-1.5.5-1.2-2.1 1.1-1a4 4 0 0 1 0-1.6l-1.1-1 1.2-2.1 1.5.5c.3-.2.6-.4.9-.5l.4-1.5Z"
            stroke-width="1.3"
            stroke-linejoin="round"
          />
          <circle cx="8" cy="8" r="1.8" stroke-width="1.3" />
        </svg>
        <span class="settings-title">{{ getMessage('settingsSectionLabel') }}</span>
      </span>

      <span class="settings-toggle-right">
        <span class="settings-summary">:{{ port }} / {{ profileName }}</span>
        <svg
          class="chevron"
          :class="{ open }"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          aria-hidden="true"
        >
          <path
            d="M6 4l4 4-4 4"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </span>
    </button>

    <div v-show="open" id="popup-settings-body" class="settings-body">
      <div class="fields-grid">
        <div class="field">
          <label for="port" class="field-label">{{ getMessage('connectionPortLabel') }}</label>
          <input
            id="port"
            type="text"
            inputmode="numeric"
            class="field-input mono"
            :value="port"
            @input="emit('update-port', $event)"
          />
        </div>

        <div class="field">
          <label for="profile" class="field-label">{{ getMessage('profileNameLabel') }}</label>
          <input
            id="profile"
            type="text"
            class="field-input"
            :value="profileName"
            :placeholder="getMessage('profileNamePlaceholder')"
            @input="emit('update-profile', $event)"
          />
        </div>
      </div>

      <div class="hygiene-block">
        <div class="hygiene-row">
          <label for="tab-idle-minutes" class="field-label">{{
            getMessage('tabIdleCloseLabel')
          }}</label>
          <div class="hygiene-controls">
            <div v-if="tabIdleCloseMinutes !== null" class="hygiene-input-wrap">
              <input
                id="tab-idle-minutes"
                type="number"
                inputmode="numeric"
                :min="MIN_TAB_IDLE_CLOSE_MINUTES"
                :max="MAX_TAB_IDLE_CLOSE_MINUTES"
                class="field-input mono hygiene-input"
                :value="tabIdleCloseMinutes"
                @change="onIdleMinutesChange($event)"
              />
              <span class="hygiene-unit">{{ getMessage('tabIdleCloseMinutesSuffix') }}</span>
            </div>
            <span v-else class="hygiene-off">{{ getMessage('tabIdleCloseOffLabel') }}</span>
            <button
              type="button"
              role="switch"
              class="switch"
              :class="{ on: tabIdleCloseMinutes !== null }"
              :aria-checked="tabIdleCloseMinutes !== null"
              :aria-label="getMessage('tabIdleCloseToggleLabel')"
              @click="toggleIdleClose"
            ></button>
          </div>
        </div>
        <p class="hygiene-hint">{{ getMessage('tabIdleCloseHint') }}</p>
        <label for="tab-keep-patterns" class="field-label keep-label">{{
          getMessage('tabKeepLabel')
        }}</label>
        <textarea
          id="tab-keep-patterns"
          class="field-input mono keep-input"
          rows="3"
          spellcheck="false"
          :placeholder="getMessage('tabKeepPlaceholder')"
          :value="keepDraft"
          @focus="onKeepPatternsFocus()"
          @input="onKeepPatternsInput($event)"
          @blur="onKeepPatternsBlur()"
        ></textarea>
        <p class="hygiene-hint">{{ getMessage('tabKeepHint') }}</p>
      </div>

      <div v-if="showMcpConfig" class="mcp-block">
        <div class="mcp-head">
          <button
            type="button"
            class="mcp-toggle"
            :aria-expanded="showConfigDetails"
            @click="showConfigDetails = !showConfigDetails"
          >
            <span>{{ getMessage('mcpServerConfigLabel') }}</span>
            <svg
              class="chevron small"
              :class="{ open: showConfigDetails }"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              aria-hidden="true"
            >
              <path
                d="M6 4l4 4-4 4"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </button>

          <button type="button" class="copy-btn" @click="emit('copy-config')">
            {{ copyLabel }}
          </button>
        </div>

        <pre v-show="showConfigDetails" class="mcp-json">{{ mcpConfigJson }}</pre>
      </div>
    </div>
  </section>
</template>

<script lang="ts" setup>
/**
 * Collapsible rare settings section for port, profile name, and MCP configuration.
 *
 * Author: Roman Chikalenko
 * Version: 1.0.0
 */
import { ref, watch } from 'vue';
import { getMessage } from '@/utils/i18n';
import {
  DEFAULT_TAB_IDLE_CLOSE_MINUTES,
  MAX_TAB_IDLE_CLOSE_MINUTES,
  MIN_TAB_IDLE_CLOSE_MINUTES,
  normalizeTabIdleCloseMinutes,
} from '@/common/tab-hygiene';
import { normalizeKeepPatterns } from '@mokuhub/mokutab-shared';

const props = defineProps<{
  open: boolean;
  port: number;
  profileName: string;
  tabIdleCloseMinutes: number | null;
  tabKeepPatterns: string[];
  showMcpConfig: boolean;
  mcpConfigJson: string;
  copyLabel: string;
}>();

const emit = defineEmits<{
  'update:open': [value: boolean];
  'update-port': [event: Event];
  'update-profile': [event: Event];
  'update-tab-idle-close': [value: number | null];
  'update-tab-keep': [value: string[]];
  'copy-config': [];
}>();

const showConfigDetails = ref(false);
const lastNumericIdleMinutes = ref(props.tabIdleCloseMinutes ?? DEFAULT_TAB_IDLE_CLOSE_MINUTES);

watch(
  () => props.tabIdleCloseMinutes,
  (next) => {
    if (typeof next === 'number') {
      lastNumericIdleMinutes.value = next;
    }
  },
);

const toggleIdleClose = () => {
  if (props.tabIdleCloseMinutes === null) {
    emit('update-tab-idle-close', lastNumericIdleMinutes.value);
  } else {
    lastNumericIdleMinutes.value = props.tabIdleCloseMinutes;
    emit('update-tab-idle-close', null);
  }
};

// What the textarea shows. While it has focus it is the user's own text: the
// normalized list is saved as they type but never written back, so a new line,
// a `# comment` or a trailing space is not removed under the caret.
const keepDraft = ref(props.tabKeepPatterns.join('\n'));
const keepFocused = ref(false);
// Set by typing, cleared on focus: a focus and blur alone must not save.
const keepTyped = ref(false);

watch(
  () => props.tabKeepPatterns.join('\n'),
  (text) => {
    if (!keepFocused.value) keepDraft.value = text;
  },
);

// Saved as the user types, so closing the popup mid-edit loses nothing.
const onKeepPatternsFocus = () => {
  keepFocused.value = true;
  keepTyped.value = false;
};

const onKeepPatternsInput = (event: Event) => {
  keepTyped.value = true;
  keepDraft.value = (event.target as HTMLTextAreaElement).value;
  emit('update-tab-keep', normalizeKeepPatterns(keepDraft.value));
};

const onKeepPatternsBlur = () => {
  keepFocused.value = false;
  if (!keepTyped.value) {
    // Nothing was typed: save nothing (the popup may have failed to read the
    // list, and writing its empty fallback back would erase the stored one),
    // and show the saved list, which may have changed while the field had focus.
    keepDraft.value = props.tabKeepPatterns.join('\n');
    return;
  }
  keepTyped.value = false;
  const normalized = normalizeKeepPatterns(keepDraft.value);
  // Show what was kept: comments, blanks and over-limit lines are dropped on save.
  keepDraft.value = normalized.join('\n');
  emit('update-tab-keep', normalized);
};

const onIdleMinutesChange = (event: Event) => {
  const target = event.target as HTMLInputElement;
  const normalized = normalizeTabIdleCloseMinutes(target.value);
  if (typeof normalized === 'number') {
    lastNumericIdleMinutes.value = normalized;
    target.value = String(normalized);
  }
  emit('update-tab-idle-close', normalized);
};
</script>

<style scoped>
.settings-card {
  border-radius: var(--r-md);
  background: var(--surface);
  box-shadow: var(--shadow-card);
  overflow: hidden;
}

.settings-toggle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  height: 36px;
  padding: 0 11px;
  text-align: left;
  transition: background 120ms ease;
}

.settings-toggle:hover {
  background: var(--fill-2);
}

.settings-toggle:focus-visible {
  outline-offset: -2px;
}

.settings-toggle-left {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.settings-icon {
  width: 14px;
  height: 14px;
  color: var(--label-2);
  flex: none;
}

.settings-title {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--label);
}

.settings-toggle-right {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.settings-summary {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--label-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 170px;
}

.chevron {
  width: 13px;
  height: 13px;
  color: var(--label-3);
  transition: transform 160ms ease;
  flex: none;
}

.chevron.open {
  transform: rotate(90deg);
}

.chevron.small {
  width: 12px;
  height: 12px;
}

.settings-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 11px 11px;
  border-top: 1px solid var(--border);
}

.fields-grid {
  display: grid;
  grid-template-columns: 92px minmax(0, 1fr);
  gap: 8px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.field-label {
  font-size: 11px;
  font-weight: 500;
  color: var(--label-2);
}

.field-input {
  width: 100%;
  height: 30px;
  padding: 0 9px;
  border: 1px solid var(--border);
  border-radius: var(--r-sm);
  background: var(--bg);
  color: var(--label);
  font-size: 12.5px;
  transition:
    border-color 120ms ease,
    box-shadow 120ms ease;
}

.field-input.mono {
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
}

.field-input::placeholder {
  color: var(--label-3);
}

.field-input:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
}

.mcp-block {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding-top: 9px;
  border-top: 1px solid var(--border);
}

.mcp-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.mcp-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--label-2);
}

.mcp-toggle:hover {
  color: var(--label);
}

.copy-btn {
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: var(--r-sm);
  background: var(--surface);
  color: var(--label-2);
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
  transition:
    background 120ms ease,
    color 120ms ease,
    border-color 120ms ease;
}

.copy-btn:hover {
  background: var(--surface-2);
  color: var(--label);
  border-color: var(--border-strong);
}

.mcp-json {
  padding: 8px 9px;
  border: 1px solid var(--border);
  border-radius: var(--r-sm);
  background: var(--bg);
  color: var(--label);
  font-family: var(--mono);
  font-size: 10.5px;
  line-height: 1.45;
  overflow-x: auto;
  white-space: pre;
}

.hygiene-block {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding-top: 9px;
  border-top: 1px solid var(--border);
}

.hygiene-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.hygiene-controls {
  display: flex;
  align-items: center;
  gap: 8px;
}

.hygiene-input-wrap {
  display: flex;
  align-items: center;
  gap: 4px;
}

.hygiene-input {
  width: 68px;
  height: 26px;
  padding: 0 7px;
  text-align: right;
}

.hygiene-unit,
.hygiene-off {
  font-size: 11px;
  color: var(--label-2);
}

.keep-label {
  margin-top: 8px;
}

.keep-input {
  width: 100%;
  box-sizing: border-box;
  resize: vertical;
}

.hygiene-hint {
  font-size: 10.5px;
  color: var(--label-3);
  line-height: 1.35;
}

.switch {
  position: relative;
  width: 32px;
  height: 18px;
  border-radius: var(--r-pill);
  background: var(--border-strong);
  flex: none;
  transition: background 140ms ease;
}

.switch::after {
  content: '';
  position: absolute;
  top: 2px;
  left: 2px;
  width: 14px;
  height: 14px;
  border-radius: var(--r-pill);
  background: #ffffff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.22);
  transition: transform 140ms ease;
}

.switch.on {
  background: var(--accent);
}

.switch.on::after {
  transform: translateX(14px);
}
</style>
