import { defineConfig } from 'vitest/config';

/**
 * Root test config: the workspaces to run, and the coverage policy they share.
 * The thresholds are a ratchet, not a target: the testing gate fails if one
 * is lowered, so the only way past a coverage gap is to close it.
 */
export default defineConfig({
    test: {
        coverage: {
            provider: 'v8',
            include: [
                'packages/shared/src/**/*.ts',
                'frontend/src/**/*.{ts,vue}',
                'api/src/**/*.ts',
                'ingestor/src/**/*.ts',
                'worker/src/**/*.ts',
            ],
            exclude: [
                '**/__tests__/**',
                '**/*.test.ts',
                '**/*.d.ts'
            ],
            reporter: ['text-summary', 'html', 'json-summary'],
            reportsDirectory: './coverage',
            thresholds: {
                statements: 80,
                branches: 80,
                functions: 80,
                lines: 80,
            },
        },
        projects: ['packages/shared', 'api', 'worker', 'db', 'frontend', 'ingestor', 'scripts'],
    },
});
