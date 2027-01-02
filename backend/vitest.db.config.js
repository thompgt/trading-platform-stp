import { defineConfig } from 'vitest/config'

/** Suites that talk to a real Postgres, QuestDB or Kafka. Run locally, never in CI. */
export const NEEDS_A_SERVER = ['test/db/**/*.test.js', 'test/ticks/questdb*.test.js', 'test/events/*.broker.test.js']

/** `npm run test:db` (scripts/testDb.js) starts the databases and runs these. */
export default defineConfig({
  test: {
    setupFiles: ['./test/setup/noExternalNetwork.js'],
    include: NEEDS_A_SERVER,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    maxWorkers: 2,
  },
})
