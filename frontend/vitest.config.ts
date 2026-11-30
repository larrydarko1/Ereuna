import { defineConfig } from 'vitest/config';
import vue from '@vitejs/plugin-vue';
import path from 'path';
import { sharedTest } from '../vitest.shared.mts';

export default defineConfig({
    plugins: [vue()],
    // vite.config.ts defines the real one from package.json; this config does not inherit it
    define: { APP_RELEASE: JSON.stringify('test') },
    test: {
        ...sharedTest,
        name: 'frontend',
        environment: 'jsdom',
        include: ['src/**/*.test.ts'],
        // Registers the i18n instance and the DOM APIs jsdom does not implement,
        // before the first component mounts.
        setupFiles: ['./vitest.setup.ts'],
        // Fails a full coverage run on a route no frontend test got a success from
        globalSetup: ['./src/__tests__/contract-coverage.ts'],
    },
    // No `css` block on purpose: Vitest leaves <style> untransformed, so the
    // SCSS that vite.config.ts injects for the dev build is never needed here.
    resolve: {
        alias: { '@': path.resolve(import.meta.dirname, 'src') },
    },
});
