/**
 * Crash notes for the API. A browser keeps no log anyone can read later, so a
 * crash in the page itself (a component that threw, an error outside Vue, a
 * promise nobody awaited) goes to POST /api/client-errors and is logged beside
 * the server's errors. A failed API call is never sent: the server logged it.
 * Nothing the user typed leaves the page, and of the URL only its path does.
 */
import type { App } from 'vue';

import type { CRASH_SOURCES } from '@ereuna/shared';

type CrashSource = (typeof CRASH_SOURCES)[number];

/** Send every crash the page catches in itself: Vue's, the window's, and unhandled promises'. */
export function installCrashReports(app: App): void {
    app.config.errorHandler = (err): void => {
        reportCrash(err, 'vue');
    };
    window.addEventListener('error', (event): void => {
        reportCrash(event.error ?? event.message, 'window');
    });
    window.addEventListener('unhandledrejection', (event): void => {
        reportCrash(event.reason, 'promise');
    });
}

/** A beacon, because it survives the tab closing and never holds the page up. */
function reportCrash(err: unknown, where: CrashSource): void {
    const error = err instanceof Error ? err : new Error(String(err));
    const body = JSON.stringify({
        message: error.message.slice(0, 500),
        stack: error.stack?.slice(0, 4000),
        where,
        path: location.pathname.slice(0, 200),
        release: APP_RELEASE,
    });
    navigator.sendBeacon('/api/client-errors', new Blob([body], { type: 'application/json' }));
}
