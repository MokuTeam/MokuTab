<template>
  <section
    v-if="pending.length > 0 || borrowed.length > 0"
    class="section"
    aria-labelledby="ns-shared-heading"
  >
    <div class="section-head">
      <h2 id="ns-shared-heading" class="section-title">{{ getMessage('nsSharedSectionLabel') }}</h2>
    </div>

    <div class="card-group">
      <div v-for="take in pending" :key="take.take_id" class="card ns-shared-row">
        <div class="ns-shared-top">
          <span class="ns-shared-account">{{ take.account }}</span>
          <span class="ns-shared-user">{{ take.user }}</span>
        </div>
        <button
          v-if="!codes[take.take_id]"
          type="button"
          class="ns-shared-button"
          :disabled="busy === take.take_id"
          @click="makeKey(take.take_id)"
        >
          {{ getMessage('nsSharedMakeKey') }}
        </button>
        <div v-else class="ns-shared-code-wrap">
          <span class="ns-shared-code" data-testid="share-code">{{ codes[take.take_id] }}</span>
          <span class="ns-shared-hint">{{ getMessage('nsSharedCodeHint') }}</span>
        </div>
        <span v-if="errors[take.take_id]" class="ns-shared-error" role="alert">
          {{ errors[take.take_id] }}
        </span>
      </div>

      <div v-for="item in borrowed" :key="item.account" class="card ns-shared-row">
        <div class="ns-shared-top">
          <span class="ns-shared-account">{{ item.account }}</span>
          <span class="ns-shared-user">{{ item.user }}</span>
          <span class="ns-shared-badge">{{ getMessage('nsSharedBorrowed') }}</span>
        </div>
        <button
          type="button"
          class="ns-shared-button"
          :disabled="busy === item.account"
          @click="giveBack(item.account)"
        >
          {{ getMessage('nsSharedReturn') }}
        </button>
        <span v-if="results[item.account]" class="ns-shared-hint" role="status">
          {{ results[item.account] }}
        </span>
      </div>
    </div>
  </section>
</template>

<script lang="ts" setup>
/**
 * NetSuite sessions teammates offered to this profile (design 2.3, 6.2).
 *
 * The code on screen comes from the one-time key this popup asked for with a
 * click; it is not copyable on purpose (no button), the person compares it by
 * eye with the confirmation page and confirms there. Metadata only: no cookie value ever
 * reaches this page.
 */
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { getMessage } from '@/utils/i18n';

interface PendingTake {
  take_id: string;
  account: string;
  user: string;
}
interface Borrowed {
  account: string;
  user: string;
}

const REFRESH_MS = 5000;
const pending = ref<PendingTake[]>([]);
const borrowed = ref<Borrowed[]>([]);
const codes = ref<Record<string, string>>({});
const errors = ref<Record<string, string>>({});
const results = ref<Record<string, string>>({});
const busy = ref<string | null>(null);
let timer: ReturnType<typeof setInterval> | null = null;

async function refresh(): Promise<void> {
  try {
    const reply = await chrome.runtime.sendMessage({ type: 'ns_share_list' });
    if (reply?.ok !== true) return;
    pending.value = Array.isArray(reply.pending) ? reply.pending : [];
    // A take that is gone at the session store takes its code with it.
    const live = new Set(pending.value.map((take) => take.take_id));
    codes.value = Object.fromEntries(Object.entries(codes.value).filter(([id]) => live.has(id)));
    borrowed.value = Array.isArray(reply.borrowed) ? reply.borrowed : [];
  } catch {
    /* the bridge is not there: the section stays as it was */
  }
}

async function makeKey(takeId: string): Promise<void> {
  busy.value = takeId;
  errors.value = { ...errors.value, [takeId]: '' };
  try {
    const reply = await chrome.runtime.sendMessage({ type: 'ns_share_key', take_id: takeId });
    if (reply?.ok === true && typeof reply.code === 'string') {
      codes.value = { ...codes.value, [takeId]: reply.code };
    } else {
      errors.value = { ...errors.value, [takeId]: getMessage('nsSharedKeyFailed') };
    }
  } catch {
    errors.value = { ...errors.value, [takeId]: getMessage('nsSharedKeyFailed') };
  } finally {
    busy.value = null;
  }
}

async function giveBack(account: string): Promise<void> {
  busy.value = account;
  try {
    const reply = await chrome.runtime.sendMessage({ type: 'ns_share_return', account });
    // "Erased" is not "reported": the owner keeps the hold until the session store has the answer.
    const key =
      reply?.ok !== true || reply.erased === 'unknown'
        ? 'nsSharedReturnUnknown'
        : reply.erased !== 'yes'
          ? 'nsSharedReturnNo'
          : reply.reported === true
            ? 'nsSharedReturnYes'
            : 'nsSharedReturnNotReported';
    results.value = { ...results.value, [account]: getMessage(key) };
  } catch {
    results.value = { ...results.value, [account]: getMessage('nsSharedReturnUnknown') };
  } finally {
    busy.value = null;
    await refresh();
  }
}

onMounted(() => {
  void refresh();
  timer = setInterval(() => void refresh(), REFRESH_MS);
});
onBeforeUnmount(() => {
  if (timer) clearInterval(timer);
});
</script>

<style scoped>
.section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ns-shared-row {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
}
.ns-shared-top {
  display: flex;
  align-items: baseline;
  gap: 8px;
}
.ns-shared-account {
  font-weight: 600;
}
.ns-shared-user,
.ns-shared-hint {
  font-size: 12px;
  opacity: 0.75;
}
.ns-shared-badge {
  font-size: 11px;
  margin-left: auto;
}
.ns-shared-code-wrap {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.ns-shared-code {
  font-size: 22px;
  letter-spacing: 2px;
  font-variant-numeric: tabular-nums;
  user-select: none;
}
.ns-shared-button {
  align-self: flex-start;
  cursor: pointer;
}
.ns-shared-error {
  color: var(--danger, #c0392b);
  font-size: 12px;
}
</style>
