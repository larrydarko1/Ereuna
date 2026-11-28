/**
 * Application entry point.
 * Boot order is load-bearing:
 *   0. Crash reports are installed first, so a crash during boot is sent too.
 *   1. Theme and locale are applied to <html> synchronously, before anything
 *      renders — both read localStorage, so the first paint is already in the
 *      right colours and the right language rather than flashing the defaults.
 *   2. The session is restored (a silent refresh against the httpOnly cookie)
 *      BEFORE the router is installed, so the first route guard knows whether
 *      the user is signed in and no one sees the sign-in page on their way to
 *      the app.
 *   3. Only then is the router installed and the app mounted.
 * `initAuth` never rejects: a failed refresh means "not signed in", which is an
 * answer, not an error.
 */
import { createApp } from 'vue';

import { initAuth } from '@/api/client';
import App from '@/App.vue';
import { initTheme, useTheme } from '@/composables/ui/useTheme';
import { i18n, initLocale } from '@/i18n';
import { installCrashReports } from '@/lib/report-crash';
import { router } from '@/router';
import '@/styles/index.scss';

const app = createApp(App);
installCrashReports(app);

initTheme();
initLocale();

app.use(i18n);

void initAuth()
    .then(async (signedIn) => {
        // Only worth a round trip once there is a session to read a theme from.
        if (signedIn) await useTheme().syncTheme();
    })
    .finally(() => {
        app.use(router);
        app.mount('#app');
    });
