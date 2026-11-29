import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    setupFiles: ['./test/setup.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // Performance suites run separately via `pnpm bench`.
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/test/perf/**'
    ]
  }
})
