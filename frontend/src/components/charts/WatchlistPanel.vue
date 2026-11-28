<script setup lang="ts">
import { computed, onMounted, ref, useTemplateRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';

import { LIMITS } from '@ereuna/shared';

import { apiErrorMessage } from '@/api/client';
import IconArrowDown from '@/components/icons/IconArrowDown.vue';
import IconArrowUp from '@/components/icons/IconArrowUp.vue';
import IconClose from '@/components/icons/IconClose.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import PromptDialog from '@/components/ui/PromptDialog.vue';
import { useMarketStatus } from '@/composables/charts/useMarketStatus';
import { useWatchlists } from '@/composables/charts/useWatchlists';
import { useLiveQuotes } from '@/composables/data/useLiveQuotes';
import { notify } from '@/composables/ui/useNotifications';
import { targetOf } from '@/utils/dom';
import { formatNumber, formatPercent } from '@/utils/formatters';

type Prompt = 'create' | 'rename' | null;

type DisplayRow = {
    ticker: string;
    price: number | null;
    changePercent: number | null;
};

const { symbol = '' } = defineProps<{ symbol?: string }>();

const emit = defineEmits<{ select: [symbol: string] }>();

// Keyed by ticker: a v-for ref array keeps a row a list switch reused in its old slot, not where the screen puts it
const rowButtons = new Map<string, HTMLButtonElement>();

const { t } = useI18n();
const {
    lists,
    activeName,
    rows,
    pending,
    loaded,
    isEmpty,
    load,
    open,
    create,
    rename,
    remove,
    addTicker,
    addTickers,
    refresh,
    removeTicker,
    reorderTickers,
} = useWatchlists();

const prompt = ref<Prompt>(null);
const confirmingDelete = ref(false);
const draftSymbol = ref('');
const busy = ref(false);
// The panel's own line: a list that could not be read, or what the add form or an import ran into
const error = ref<string | null>(null);
const dialogError = ref<string | null>(null);
const notice = ref<string | null>(null);
const fileInput = useTemplateRef<HTMLInputElement>('fileInput');

const tickers = computed(() => rows.value.map((row) => row.ticker));

// The chart's and the portfolio's gate: the feed carries stocks only, and only
// during the session.
const market = useMarketStatus(() => false);
const { quotes } = useLiveQuotes(
    () => tickers.value,
    () => market.status.value === 'open' && tickers.value.length > 0,
);

// A live quote outranks the stored one: the server measured its change against
// the previous session, which a row read before the last bell may predate
const displayRows = computed<DisplayRow[]>(() =>
    rows.value.map(({ ticker, quote }) => {
        const live = quotes.value[ticker];
        if (live !== undefined) return { ticker, price: live.price, changePercent: live.changePercent };
        return { ticker, price: quote?.close ?? null, changePercent: quote?.changePercent ?? null };
    }),
);

/**
 * Every request goes through here, so the busy flag covers them all. It answers
 * why the request failed, or null, and the caller puts that where it was made.
 */
async function attempt(action: () => Promise<void>): Promise<string | null> {
    busy.value = true;
    try {
        await action();
        return null;
    } catch (err) {
        return apiErrorMessage(err, t('watchlist.actionFailed'));
    } finally {
        busy.value = false;
    }
}

async function submitPrompt(value: string): Promise<void> {
    const mode = prompt.value;
    const current = activeName.value;
    dialogError.value = await attempt(async () => {
        if (mode === 'create') await create(value);
        else if (mode === 'rename' && current !== null) await rename(current, value);
    });
    if (dialogError.value === null) prompt.value = null;
}

async function confirmDelete(): Promise<void> {
    const current = activeName.value;
    if (current === null) return;
    dialogError.value = await attempt(() => remove(current));
    if (dialogError.value === null) confirmingDelete.value = false;
}

async function submitSymbol(): Promise<void> {
    const value = draftSymbol.value.trim().toUpperCase();
    if (value === '') return;
    error.value = await attempt(() => addTicker(value));
    if (error.value === null) draftSymbol.value = '';
}

// A row that did not move or did not go shows nothing of the failure itself
async function changeRows(action: () => Promise<void>): Promise<void> {
    const failure = await attempt(action);
    // eslint-disable-next-line larry/notify-translated -- `attempt` returns the client interceptor's translation of the API's code, or this file's `t()` fallback
    if (failure !== null) notify.error(failure);
}

function moveRow(index: number, delta: number): void {
    const target = index + delta;
    if (target < 0 || target >= tickers.value.length) return;
    const next = [...tickers.value];
    next.splice(target, 0, ...next.splice(index, 1));
    void changeRows(() => reorderTickers(next));
}

async function readList(action: () => Promise<void>): Promise<void> {
    error.value = await attempt(action);
}

function pickList(event: Event): void {
    const name = targetOf(event, HTMLSelectElement).value;
    void readList(() => open(name));
}

async function importFile(event: Event): Promise<void> {
    const input = targetOf(event, HTMLInputElement);
    const file = input.files?.[0];
    input.value = ''; // So picking the same file twice fires again.
    if (file === undefined) return;

    notice.value = null;
    const text = await file.text();
    const symbols = [
        ...new Set(
            text
                .split(/[\s,;]+/u)
                .map((entry) => entry.trim().toUpperCase())
                .filter((entry) => entry !== ''),
        ),
    ];

    if (symbols.length === 0) {
        error.value = t('watchlist.noSymbolsInFile');
        return;
    }
    // A file the list could never hold is refused before the first of its writes
    if (symbols.length > LIMITS.tickersPerWatchlist) {
        error.value = t('watchlist.tooManySymbols', { max: LIMITS.tickersPerWatchlist });
        return;
    }

    error.value = await attempt(async () => {
        const result = await addTickers(symbols);
        notice.value = t('watchlist.imported', { added: result.added, skipped: result.rejected.length });
    });
}

function exportList(): void {
    if (activeName.value === null) return;
    const blob = new Blob([tickers.value.join('\n')], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${activeName.value}.txt`;
    anchor.click();
    URL.revokeObjectURL(url);
}

/** Moves from the row the key was pressed on, which the chart's symbol need not be in. */
function onKeydown(event: KeyboardEvent, index: number): void {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;

    const target = tickers.value[event.key === 'ArrowDown' ? index + 1 : index - 1];
    if (target === undefined) return;

    event.preventDefault();
    emit('select', target);
    rowButtons.get(target)?.focus();
}

function bindRowButton(ticker: string, element: unknown): void {
    if (element instanceof HTMLButtonElement) rowButtons.set(ticker, element);
    else rowButtons.delete(ticker);
}

function changeTone(value: number | null): string {
    if (value === null || value === 0) return '';
    return value > 0 ? 'watchlist__change--up' : 'watchlist__change--down';
}

// A reason left from a cancelled dialog would otherwise greet the next one opened
watch([prompt, confirmingDelete], () => {
    dialogError.value = null;
});

// The rows outlive the panel, and this one may mount after the bell with rows
// read during the session, priced before the day's close existed
onMounted(() => {
    void readList(() => (loaded.value ? refresh() : load()));
});

// A tab left open overnight holds rows read before the last bell, so their
// close is two sessions old by the next open
watch(
    () => market.status.value,
    (status) => {
        if (status === 'open') void readList(refresh);
    },
);
</script>

<template>
    <section
        class="watchlist"
        :aria-label="t('watchlist.title')">
        <header class="watchlist__header">
            <label
                class="watchlist__picker-label"
                for="watchlist-picker"
                >{{ t('watchlist.myWatchlists') }}</label
            >
            <select
                id="watchlist-picker"
                class="watchlist__picker"
                :value="activeName ?? ''"
                :disabled="lists.length === 0"
                @change="pickList">
                <option
                    v-for="list in lists"
                    :key="list.id"
                    :value="list.name">
                    {{ list.name }} ({{ list.tickerCount }})
                </option>
            </select>

            <div class="watchlist__tools">
                <button
                    type="button"
                    :disabled="busy"
                    @click="prompt = 'create'"
                    >{{ t('watchlist.create') }}</button
                >
                <button
                    type="button"
                    :disabled="busy || activeName === null"
                    @click="prompt = 'rename'">
                    {{ t('watchlist.rename') }}
                </button>
                <button
                    type="button"
                    :disabled="busy || activeName === null"
                    @click="confirmingDelete = true">
                    {{ t('common.delete') }}
                </button>
                <button
                    type="button"
                    :disabled="busy || activeName === null"
                    @click="fileInput?.click()">
                    {{ t('common.import') }}
                </button>
                <button
                    type="button"
                    :disabled="activeName === null || rows.length === 0"
                    @click="exportList">
                    {{ t('common.export') }}
                </button>
                <input
                    ref="fileInput"
                    class="watchlist__file"
                    type="file"
                    accept=".txt,text/plain"
                    :aria-label="t('common.import')"
                    @change="importFile" />
            </div>
        </header>

        <form
            v-if="activeName !== null"
            class="watchlist__add"
            @submit.prevent="submitSymbol">
            <label
                class="watchlist__add-label"
                for="watchlist-add"
                >{{ t('watchlist.addSymbol') }}</label
            >
            <input
                id="watchlist-add"
                v-model="draftSymbol"
                class="watchlist__add-input"
                type="text"
                autocapitalize="characters"
                :placeholder="t('watchlist.symbolPlaceholder')" />
            <button
                type="submit"
                :disabled="busy || draftSymbol.trim() === ''"
                >{{ t('common.add') }}</button
            >
        </form>

        <p
            v-if="error !== null"
            class="watchlist__message watchlist__message--error"
            role="alert"
            >{{ error }}</p
        >
        <p
            v-else-if="notice !== null"
            class="watchlist__message"
            role="status"
            >{{ notice }}</p
        >

        <p
            v-if="pending && rows.length === 0"
            class="watchlist__message"
            >{{ t('sidebar.loading') }}</p
        >
        <p
            v-else-if="isEmpty"
            class="watchlist__message"
            >{{ t('watchlist.noWatchlists') }}</p
        >
        <p
            v-else-if="rows.length === 0"
            class="watchlist__message"
            >{{ t('watchlist.noSymbols') }}</p
        >

        <ul
            v-else
            class="watchlist__rows">
            <li
                v-for="(row, index) in displayRows"
                :key="row.ticker"
                class="watchlist__row"
                :class="{ 'watchlist__row--active': row.ticker === symbol }">
                <button
                    :ref="(element) => bindRowButton(row.ticker, element)"
                    type="button"
                    class="watchlist__symbol"
                    :aria-current="row.ticker === symbol"
                    @click="emit('select', row.ticker)"
                    @keydown="onKeydown($event, index)">
                    <span class="watchlist__ticker">{{ row.ticker }}</span>
                    <span class="watchlist__price">
                        {{ row.price === null ? '—' : formatNumber(row.price, 2) }}
                    </span>
                    <span
                        class="watchlist__change"
                        :class="changeTone(row.changePercent)">
                        {{ row.changePercent === null ? '' : formatPercent(row.changePercent) }}
                    </span>
                </button>

                <button
                    type="button"
                    class="watchlist__icon"
                    :aria-label="t('watchlist.moveUp', { symbol: row.ticker })"
                    :disabled="index === 0 || busy"
                    @click="moveRow(index, -1)">
                    <IconArrowUp />
                </button>
                <button
                    type="button"
                    class="watchlist__icon"
                    :aria-label="t('watchlist.moveDown', { symbol: row.ticker })"
                    :disabled="index === rows.length - 1 || busy"
                    @click="moveRow(index, 1)">
                    <IconArrowDown />
                </button>
                <button
                    type="button"
                    class="watchlist__icon"
                    :aria-label="t('watchlist.removeSymbol', { symbol: row.ticker })"
                    :disabled="busy"
                    @click="changeRows(() => removeTicker(row.ticker))">
                    <IconClose />
                </button>
            </li>
        </ul>

        <PromptDialog
            v-if="prompt !== null"
            :title="prompt === 'create' ? t('watchlist.create') : t('watchlist.rename')"
            :label="t('watchlist.name')"
            :initial="prompt === 'rename' ? (activeName ?? '') : ''"
            :pending="busy"
            :error="dialogError"
            @submit="submitPrompt"
            @close="prompt = null" />

        <ConfirmDialog
            v-if="confirmingDelete"
            :title="t('watchlist.confirmDelete')"
            :message="t('watchlist.confirmDeleteBody', { name: activeName ?? '' })"
            :confirm-label="t('common.delete')"
            :pending="busy"
            :error="dialogError"
            @confirm="confirmDelete"
            @close="confirmingDelete = false" />
    </section>
</template>

<style lang="scss" scoped>
.watchlist {
    display: flex;
    flex-direction: column;
    gap: $space-2;
    padding: $space-2;
    border-radius: $radius-md;
    background: $color-surface;
}

.watchlist__header {
    display: flex;
    flex-direction: column;
    gap: $space-1;
}

.watchlist__picker-label,
.watchlist__add-label {
    color: $color-text-muted;
    font-size: $font-size-xs;
}

.watchlist__picker {
    width: 100%;
    font-size: $font-size-sm;
}

.watchlist__add-input {
    width: 100%;
    padding: $space-1 $space-2;
    border: $border-width solid $color-elevated;
    border-radius: $radius-sm;
    background: $color-bg;
    color: $color-text;
    font-size: $font-size-sm;
}

.watchlist__tools {
    display: flex;
    flex-wrap: wrap;
    gap: $space-1;

    button {
        padding: $space-1 $space-2;
        border: $border-width solid $color-elevated;
        border-radius: $radius-sm;
        background: none;
        color: $color-text-muted;
        font-size: $font-size-xs;
        cursor: pointer;

        &:hover:not(:disabled) {
            color: $color-text;
        }

        &:disabled {
            opacity: 0.4;
            cursor: not-allowed;
        }
    }
}

// Hidden but focusable is a trap; the button above opens it, so it is neither.
.watchlist__file {
    display: none;
}

.watchlist__add {
    display: flex;
    flex-wrap: wrap;
    gap: $space-1;
    align-items: center;

    button {
        padding: $space-1 $space-3;
        border: none;
        border-radius: $radius-sm;
        background: $color-accent-1;
        color: $color-text-inverted;
        font-size: $font-size-xs;
        cursor: pointer;

        &:disabled {
            opacity: 0.5;
            cursor: not-allowed;
        }
    }
}

.watchlist__add-input {
    flex: 1;
    min-width: 96px;
}

.watchlist__message {
    margin: 0;
    color: $color-text-muted;
    font-size: $font-size-sm;
}

.watchlist__message--error {
    color: $color-negative;
}

.watchlist__rows {
    margin: 0;
    padding: 0;
    list-style: none;
}

.watchlist__row {
    display: flex;
    margin: $space-1 0;
    align-items: center;
    border-radius: $radius-sm;

    &:hover {
        background: $color-elevated;
    }
}

.watchlist__row--active {
    background: $color-elevated;
}

.watchlist__symbol {
    display: flex;
    flex: 1;
    gap: $space-2;
    align-items: baseline;
    min-width: 0;
    padding: $space-1 $space-2;
    border: none;
    background: none;
    color: $color-text;
    font-size: $font-size-sm;
    text-align: start;
    cursor: pointer;
}

.watchlist__ticker {
    flex: 1;
    overflow: hidden;
    font-weight: $font-weight-medium;
    white-space: nowrap;
    text-overflow: ellipsis;
}

.watchlist__price,
.watchlist__change {
    font-variant-numeric: tabular-nums;
}

.watchlist__change--up {
    color: $color-positive;
}

.watchlist__change--down {
    color: $color-negative;
}

.watchlist__icon {
    flex: none;
    width: 24px;
    border: none;
    background: none;
    color: $color-text-muted;
    cursor: pointer;

    &:hover:not(:disabled) {
        color: $color-text;
    }

    &:disabled {
        opacity: 0.3;
        cursor: not-allowed;
    }

    svg {
        display: block;
        width: 16px;
        height: 16px;
    }
}
</style>
