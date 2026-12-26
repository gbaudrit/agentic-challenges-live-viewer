import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.e2e.ts',
  timeout: 45_000,
  expect: { timeout: 8000 },
  use: { browserName: 'chromium', trace: 'retain-on-failure' }
});
