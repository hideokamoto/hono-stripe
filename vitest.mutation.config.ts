import { defineConfig } from 'vitest/config'

// Vitest config for mutation testing (Stryker and mutator): the `unit` project of
// vitest.config.ts on its own. Given vitest.config.ts, Stryker also runs the
// `integration` project, which fails when stripe-mock is not reachable.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.{ts,tsx}'],
    exclude: ['test/integration/**'],
  },
})
