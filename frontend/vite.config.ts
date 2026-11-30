import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import autoprefixer from 'autoprefixer';
import { readFileSync } from 'fs';
import path from 'path';

const { version } = JSON.parse(readFileSync(path.resolve(import.meta.dirname, 'package.json'), 'utf8')) as {
    version: string;
};

export default defineConfig({
    plugins: [vue()],
    // Crash notes name the release they came from (lib/report-crash.ts)
    define: { APP_RELEASE: JSON.stringify(version) },
    // @ereuna/shared is consumed as TypeScript source and its tsconfig targets
    // Node, not the browser. The browser target is this app's to decide, not the
    // shared package's, so state it here — and state it to match the
    // browserslist field rather than leaving it implied.
    oxc: { target: 'es2025' },
    build: { target: 'es2025' },
    resolve: {
        alias: {
            '@': path.resolve(import.meta.dirname, 'src'),
        },
    },
    css: {
        postcss: {
            plugins: [autoprefixer()],
        },
        preprocessorOptions: {
            scss: {
                // Tokens only. `@/styles` (index.scss) also `@use`s themes,
                // base, components and layout, all of which EMIT CSS — and
                // since every SFC <style> block is its own Sass compilation,
                // injecting the barrel would re-emit the entire global
                // stylesheet, all themes included, once per component.
                // index.scss is loaded once from main.ts; SFCs need the vars.
                additionalData: (source: string, filename: string) =>
                    filename.endsWith('index.scss')
                        ? source
                        : `@use 'sass:color';\n@use '@/styles/variables' as *;\n${source}`,
            },
        },
    },
    server: {
        port: 3500,
        proxy: {
            // No rewrite: the API mounts everything under /api itself, so the
            // path the browser asks for is the path the server serves.
            '/api': {
                target: 'http://localhost:5500',
                changeOrigin: true,
            },
            // The live market feed rides the API's own HTTP server, so it is
            // the same target as /api — `ws` is what carries the upgrade.
            '/socket.io': {
                target: 'http://localhost:5500',
                ws: true,
                changeOrigin: true,
            },
        },
    },
});
