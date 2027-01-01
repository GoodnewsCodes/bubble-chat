import { defineConfig } from 'vitest/config';

export default defineConfig({
  // The first test to load the call libraries can take over 5 s when every file runs at once.
  test: { testTimeout: 20_000, setupFiles: ['./tests/setup.ts'], env: { DATA_KEYS: `k1:${Buffer.alloc(32, 7).toString('base64')}` } },
});
