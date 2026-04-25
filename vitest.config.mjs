import 'dotenv/config';
import { defineConfig } from 'vitest/config';

export default defineConfig(({ mode }) => ({
  test: {
    // Tests live in tests/**/*.test.mjs
    include: ['tests/**/*.test.mjs', 'test/**/*.test.mjs'],
    // Each test file assembles and runs a GoldenGate binary —
    // allow up to 60 s per test.
    testTimeout: 60_000,
    // Run sequentially: GoldenGate iix is not safe to parallelize
    // (out.dat in the same directory would collide).
    maxWorkers: 1,
    isolate: false,
    // Concise output; diff shows hex buffers cleanly
    reporters: ['verbose'],
  }
}));
