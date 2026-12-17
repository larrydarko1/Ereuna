import { knip } from '@larrydarko/lint-config/knip';

export default knip({
    workspaces: {
        '.': {
            entry: [
                'scripts/**/*.ts!',
                'e2e/support/global-setup.ts',
                'e2e/support/global-teardown.ts',
                'e2e/fuzz/run.ts',
                // Read by the root Vitest config's `projects`; scripts/ is not a workspace, so knip's Vitest plugin never finds it
                'scripts/vitest.config.ts',
            ],
            project: ['scripts/**/*.ts!', 'e2e/**/*.ts', '*.{ts,mts,js}'],
        },
        'frontend': { entry: ['index.html!'], project: ['src/**/*.{ts,vue}!', '*.ts'] },
        'api': { project: ['src/**/*.ts!', '*.ts'] },
        // `npm run nightly` and `npm run backfill` start at their own files, behind an env prefix knip does not read
        'worker': { entry: ['src/index.ts!', 'src/nightly.ts!', 'src/backfill.ts!'], project: ['src/**/*.ts!'] },
        // `npm run sim` starts at the simulator, behind an env prefix knip does not read
        'ingestor': { entry: ['src/index.ts!', 'src/simulator/index.ts!'], project: ['src/**/*.ts!'] },
        'db': { entry: ['migrate-mongo-config.js!', 'migrations/*.js!'], project: ['**/*.{js,ts}'] },
        'packages/shared': {
            project: ['src/**/*.ts!'],
            ignoreDependencies: ['pino-pretty'],
        },
    },
    tags: ['-public'],
    // System tools the db, redis, backup and restore scripts call, installed by
    // Homebrew rather than npm — the last two ship in mongodb-database-tools.
    ignoreBinaries: ['brew', 'redis-server', 'mongodump', 'mongorestore'],
});
