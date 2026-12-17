import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CHART_TIMEFRAMES } from '@ereuna/shared';
import type { AssetProfile, Candle, ChartSeries } from '@ereuna/shared';

import { chartSeries, noDrawings, preferences } from '@/__tests__/support/answers';
import { assetProfile } from '@/__tests__/support/assets';
import { elementOf, getElement } from '@/__tests__/support/dom';
import { mockApi } from '@/__tests__/support/msw';
import { socket } from '@/__tests__/support/socket';
import { clearAuth } from '@/api/client';
import PriceChart from '@/components/charts/PriceChart.vue';
import { loadPreferences } from '@/composables/data/usePreferences';
import { useNotifications } from '@/composables/ui/useNotifications';
import { EOD_TIMEFRAMES, TIMEFRAME_LABELS } from '@/constants/chart';
import { i18n } from '@/i18n';

vi.mock('@/api/socket', async () => (await import('@/__tests__/support/socket')).socketModule());

const api = mockApi();
const { notifications, dismiss } = useNotifications();

const DAY_MS = 86_400_000;
const FIRST_DAY = Date.UTC(2023, 10, 14);

const RUN = Array.from({ length: 40 }, (_, index) => 100 + Math.sin(index / 3) * 10);

/** A daily bar's time as the API writes it: the date alone. */
const day = (index: number): string => new Date(FIRST_DAY + index * DAY_MS).toISOString().slice(0, 10);

const candle = (index: number, close: number): Candle => ({
    time: day(index),
    open: close - 1,
    high: close + 2,
    low: close - 2,
    close,
});

const series = (closesIn: number[] = RUN): ChartSeries =>
    chartSeries('AAPL', {
        candles: closesIn.map((close, index) => candle(index, close)),
        volume: closesIn.map((_, index) => ({ time: day(index), value: 1_000_000 })),
    });

const profile = (over: Partial<AssetProfile> = {}): AssetProfile => assetProfile(over);

const chart = async (props: Record<string, unknown> = {}): Promise<VueWrapper> => {
    const wrapper = mount(PriceChart, { props: { symbol: 'AAPL', ...props }, attachTo: document.body });
    await flushPromises();
    await flushPromises();
    return wrapper;
};

const click = async (element: HTMLElement | undefined): Promise<void> => {
    element?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await flushPromises();
};

const toolbarButton = (wrapper: VueWrapper, label: string): HTMLElement => {
    const node = wrapper.findAll('.toolbar__button').find((button) => button.attributes('aria-label') === label);
    if (node === undefined) throw new Error(`no toolbar button labelled ${label}`);
    return elementOf(node.element, HTMLElement);
};

const timeframes = (wrapper: VueWrapper): string[] =>
    wrapper.findAll('.price-chart__timeframe').map((node) => node.text());

beforeEach(() => {
    clearAuth();
    localStorage.clear();
    document.body.innerHTML = '';
    for (const notice of [...notifications.value]) dismiss(notice.id);
    api.on('GET /api/preferences', preferences());
    api.on('GET /api/charts/AAPL', series());
    api.on('GET /api/charts/MSFT', { ...series(), symbol: 'MSFT' });
    api.on('GET /api/charts/AAPL/drawings', noDrawings());
    api.on('GET /api/charts/MSFT/drawings', noDrawings());
    api.on('DELETE /api/charts/AAPL/drawings', null, { status: 204 });
    // Leaving a chart writes what is on screen, so a switch or an unmount saves
    api.on('PUT /api/charts/AAPL/drawings', noDrawings());
    api.on('PUT /api/charts/MSFT/drawings', noDrawings());
    api.on('GET /api/market/holidays', { holidays: [] });
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe('PriceChart', () => {
    it('reads the daily series for the symbol it was given', async () => {
        await chart();

        const read = api.calls.find((call) => call.path === '/api/charts/AAPL');
        expect(read?.search.get('timeframe')).toBe('daily');
    });

    it('offers every timeframe for a listing with intraday bars', async () => {
        const wrapper = await chart({ profile: profile({ exchange: 'NASDAQ' }) });

        expect(timeframes(wrapper)).toEqual(CHART_TIMEFRAMES.map((one) => TIMEFRAME_LABELS[one]));
    });

    it('offers only the end-of-day timeframes where there are no intraday bars', async () => {
        const wrapper = await chart({ profile: profile({ exchange: 'LSE' }) });

        expect(timeframes(wrapper)).toEqual(EOD_TIMEFRAMES.map((one) => TIMEFRAME_LABELS[one]));
    });

    it('re-reads the series for the timeframe that was picked', async () => {
        api.on('GET /api/charts/AAPL', series());
        const wrapper = await chart({ profile: profile() });

        await wrapper.findAll('.price-chart__timeframe')[1]?.trigger('click');
        await flushPromises();

        expect(api.last().search.get('timeframe')).toBe(CHART_TIMEFRAMES[1]);
    });

    it('marks the timeframe in view as pressed, and only that one', async () => {
        const wrapper = await chart({ profile: profile() });

        expect(wrapper.findAll('.price-chart__timeframe[aria-pressed="true"]')).toHaveLength(1);
    });

    it('re-reads the series when the chart moves to another symbol', async () => {
        const wrapper = await chart();

        await wrapper.setProps({ symbol: 'MSFT' });
        await flushPromises();

        expect(api.calls.some((call) => call.path === '/api/charts/MSFT')).toBe(true);
    });

    it('spins while the series is being read', () => {
        api.on('GET /api/charts/AAPL', series());
        const wrapper = mount(PriceChart, { props: { symbol: 'AAPL' } });

        expect(wrapper.find('.price-chart__overlay').exists()).toBe(true);
    });

    it('says there is nothing to draw rather than an empty canvas', async () => {
        api.on('GET /api/charts/AAPL', series([]));

        const wrapper = await chart();

        expect(wrapper.get('.price-chart__overlay').text()).toBe(i18n.global.t('charts.noData'));
    });

    it('reports a failed read over the canvas', async () => {
        api.on('GET /api/charts/AAPL', { error: 'INTERNAL' }, { status: 500 });

        const wrapper = await chart();

        expect(wrapper.get('[role="alert"]').text()).toBe(i18n.global.t('errors.INTERNAL'));
    });

    it('flags a delisted instrument on the legend', async () => {
        const wrapper = await chart({ profile: profile({ delisted: true }) });

        expect(wrapper.findAll('.legend__badge').map((node) => node.text())).toContain(
            i18n.global.t('charts.delisted'),
        );
    });

    it('flags an instrument hidden from the screener, which is when people ask why', async () => {
        api.on('GET /api/preferences', preferences({ hiddenSymbols: ['AAPL'] }));
        await loadPreferences(true);

        const wrapper = await chart({ profile: profile() });

        expect(wrapper.findAll('.legend__badge').map((node) => node.text())).toContain(i18n.global.t('charts.hidden'));
    });

    it('flags a listing that only has end-of-day bars', async () => {
        const wrapper = await chart({ profile: profile({ exchange: 'LSE' }) });

        expect(wrapper.findAll('.legend__badge').map((node) => node.text())).toContain(i18n.global.t('charts.eodOnly'));
    });

    it('offers the signals only for an instrument that has some', async () => {
        const without = await chart({ profile: profile({ signals: [] }) });
        expect(without.findAll('.toolbar__button').map((node) => node.attributes('aria-label'))).not.toContain(
            i18n.global.t('charts.signals.title'),
        );

        const withSignals = await chart({
            profile: profile({
                signals: [
                    {
                        date: '2026-03-04',
                        direction: 'BUY',
                        strategy: 'RSI_Oversold',
                        description: 'Oversold',
                        price: 100,
                        indicatorValue: 28,
                    },
                ],
            }),
        });
        await click(toolbarButton(withSignals, i18n.global.t('charts.signals.title')));

        expect(document.body.querySelector('.signals__list')).not.toBeNull();
        withSignals.unmount();
    });

    it('opens the settings, the patterns and the screenshot dialogs', async () => {
        const wrapper = await chart({ profile: profile() });

        await click(toolbarButton(wrapper, i18n.global.t('charts.settings.title')));
        expect(document.body.querySelector('.chart-settings')).not.toBeNull();
        await click(getElement('.dialog__close'));

        await click(toolbarButton(wrapper, i18n.global.t('charts.tools.screenshot')));
        expect(document.body.querySelector('.screenshot')).not.toBeNull();
        wrapper.unmount();
    });

    it('tells the user when the screenshot cannot be made, instead of doing nothing', async () => {
        // A browser hands toBlob a null when it cannot encode the canvas (one too large, say); jsdom never calls back
        vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) => {
            callback(null);
        });
        const wrapper = await chart({ profile: profile() });
        await click(toolbarButton(wrapper, i18n.global.t('charts.tools.screenshot')));
        // jsdom loads no images, so a wordmark in the header would keep the export waiting forever
        const [, logo] = document.body.querySelectorAll<HTMLInputElement>('.screenshot__option input');
        logo?.click();

        await click(getElement('.screenshot__download'));

        expect(notifications.value.map((notice) => notice.message)).toEqual([
            i18n.global.t('charts.screenshot.failed'),
        ]);
        wrapper.unmount();
    });

    it('picks up a drawing tool and puts it down again', async () => {
        const wrapper = await chart({ profile: profile() });

        await click(toolbarButton(wrapper, i18n.global.t('charts.tools.ruler')));
        expect(toolbarButton(wrapper, i18n.global.t('charts.tools.ruler')).getAttribute('aria-pressed')).toBe('true');

        await click(toolbarButton(wrapper, i18n.global.t('charts.tools.ruler')));
        expect(toolbarButton(wrapper, i18n.global.t('charts.tools.ruler')).getAttribute('aria-pressed')).toBe('false');
    });

    it('puts a tool down on escape', async () => {
        const wrapper = await chart({ profile: profile() });
        await click(toolbarButton(wrapper, i18n.global.t('charts.tools.box')));

        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        await flushPromises();

        expect(toolbarButton(wrapper, i18n.global.t('charts.tools.box')).getAttribute('aria-pressed')).toBe('false');
    });

    it('leaves a delete alone while a text annotation has focus', async () => {
        const wrapper = await chart({ profile: profile() });
        const input = document.createElement('input');
        document.body.append(input);
        input.focus();

        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete' }));
        await flushPromises();

        expect(wrapper.find('.price-chart').exists()).toBe(true);
        input.remove();
    });

    it('shows the pattern list once the overlay is on', async () => {
        const wrapper = await chart({ profile: profile() });

        await click(toolbarButton(wrapper, i18n.global.t('charts.tools.patterns')));

        expect(toolbarButton(wrapper, i18n.global.t('charts.tools.patterns')).getAttribute('aria-pressed')).toBe(
            'true',
        );
        wrapper.unmount();
    });

    it('offers no clear while there is nothing drawn to clear', async () => {
        const wrapper = await chart({ profile: profile() });

        expect(wrapper.findAll('.toolbar__button').map((node) => node.attributes('aria-label'))).not.toContain(
            i18n.global.t('charts.tools.clear'),
        );
    });

    it('reads the drawings stored for this symbol and timeframe', async () => {
        await chart({ profile: profile() });

        const read = api.calls.find((call) => call.path === '/api/charts/AAPL/drawings');
        expect(read?.search.get('timeframe')).toBe('daily');
    });

    it('asks where to start a replay, and shows the transport once it runs', async () => {
        const wrapper = await chart({ profile: profile() });

        await click(toolbarButton(wrapper, i18n.global.t('charts.replay.start')));
        expect(document.body.querySelector('.replay-start')).not.toBeNull();

        await click(getElement('.replay-start__confirm'));

        expect(wrapper.find('.replay').exists()).toBe(true);
        wrapper.unmount();
    });

    it('closes the start dialog without replaying when it is dismissed', async () => {
        const wrapper = await chart({ profile: profile() });

        await click(toolbarButton(wrapper, i18n.global.t('charts.replay.start')));
        await click(getElement('.dialog__close'));

        expect(document.body.querySelector('.replay-start')).toBeNull();
        expect(wrapper.find('.replay').exists()).toBe(false);
        wrapper.unmount();
    });

    it('names the timeframe group for a screen reader', async () => {
        const wrapper = await chart();

        expect(wrapper.get('.price-chart__timeframes').attributes('aria-label')).toBe(
            i18n.global.t('charts.timeframeLabel'),
        );
    });

    it('opens on the timeframe it was given rather than always on daily', async () => {
        api.on('GET /api/charts/AAPL', { ...series(), timeframe: 'weekly' });

        await chart({ initialTimeframe: 'weekly' });

        const read = api.calls.find((call) => call.path === '/api/charts/AAPL');
        expect(read?.search.get('timeframe')).toBe('weekly');
    });

    // Two of these stack beside the screener's results table, where the drawing
    // tools have nothing to draw on and two toolbars is one too many.
    it('drops the toolbar when it is compact, and keeps the timeframes', async () => {
        const wrapper = await chart({ profile: profile(), compact: true });

        expect(wrapper.find('.toolbar').exists()).toBe(false);
        expect(timeframes(wrapper).length).toBeGreaterThan(0);
        wrapper.unmount();
    });

    it('re-reads the newest bars when the live feed comes back after a drop', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-07-15T14:00:00Z'));
        // Charts mounted by earlier tests would answer the reconnect too
        socket.reset();
        await chart({ profile: profile({ exchange: 'NASDAQ' }) });
        const reads = (): number => api.calls.filter((call) => call.path === '/api/charts/AAPL').length;
        const before = reads();

        socket.deliver('disconnect', 'transport close');
        socket.deliver('connect', undefined);
        await flushPromises();

        expect(reads()).toBe(before + 1);
    });

    it('tears the chart down when it goes away', async () => {
        const wrapper = await chart({ profile: profile() });

        wrapper.unmount();

        expect(document.body.querySelector('.price-chart')).toBeNull();
    });
});
