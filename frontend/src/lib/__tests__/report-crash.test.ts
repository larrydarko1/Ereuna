import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, defineComponent, type App } from 'vue';

import { clientErrorBody } from '@ereuna/shared';

import { installCrashReports } from '@/lib/report-crash';

const sendBeacon = vi.fn((_url: string, _body: Blob): boolean => true);

/** A component that throws as Vue sets it up, which Vue hands to its errorHandler. */
const crashingApp = (): App =>
    createApp(
        defineComponent({
            setup: (): never => {
                throw new Error('setup failed');
            },
        }),
    );

/** The last note sent, as the API would parse it. */
async function sentNote(): Promise<unknown> {
    const call = sendBeacon.mock.calls.at(-1);
    if (call === undefined) throw new Error('no note was sent');
    const [url, blob] = call;
    expect(url).toBe('/api/client-errors');
    expect(blob.type).toBe('application/json');
    const note: unknown = JSON.parse(await blob.text());
    return note;
}

const throwOutsideVue = (error: unknown): boolean => window.dispatchEvent(new ErrorEvent('error', { error }));

const rejectUnawaited = (reason: unknown): boolean =>
    window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason }));

beforeAll(() => {
    Object.defineProperty(navigator, 'sendBeacon', { value: sendBeacon, configurable: true });
    installCrashReports(crashingApp());
});

beforeEach(() => {
    sendBeacon.mockClear();
    window.history.replaceState(null, '', '/charts/AAPL?token=abc#notes');
});

describe('installCrashReports', () => {
    it('sends a crash Vue caught in a component', async () => {
        const app = crashingApp();
        installCrashReports(app);
        app.mount(document.createElement('div'));

        expect(await sentNote()).toMatchObject({ message: 'setup failed', where: 'vue' });
    });

    it('sends an error thrown outside Vue', async () => {
        throwOutsideVue(new Error('outside Vue'));

        expect(await sentNote()).toMatchObject({ message: 'outside Vue', where: 'window' });
    });

    it('sends a promise nobody awaited, turning a reason that is not an Error into its message', async () => {
        rejectUnawaited('plain string');

        expect(await sentNote()).toMatchObject({ message: 'plain string', where: 'promise' });
    });
});

describe('the note', () => {
    it('says where it broke, and of the URL only its path', async () => {
        throwOutsideVue(new Error('x is undefined'));

        const note = clientErrorBody.parse(await sentNote());
        expect(note).toMatchObject({ message: 'x is undefined', path: '/charts/AAPL', release: 'test' });
        expect(note.stack).toContain('x is undefined');
        expect(JSON.stringify(note)).not.toMatch(/token|notes/);
    });

    it('is one the API accepts, even from a message and stack past its caps', async () => {
        const error = new Error('m'.repeat(600));
        error.stack = 's'.repeat(5000);
        throwOutsideVue(error);

        expect(clientErrorBody.safeParse(await sentNote()).success).toBe(true);
    });
});
