import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: 'tests/app',
  outputDir: 'test-results',
  fullyParallel: true,
  workers: 4,
  timeout: 40_000,
  expect: { timeout: 10_000 },
  use: { actionTimeout: 10_000 },
  reporter: 'list'
})
