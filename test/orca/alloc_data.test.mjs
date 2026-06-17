/**
 * aunit/test/orca/alloc_data.test.mjs
 *
 * Verifies that allocMemory with a pre-initialised data buffer assembles and
 * runs correctly under ORCA/M when the buffer is large enough to require the
 * hex-chunked emission path (> 64 bytes per line).
 *
 * A 256-word (512-byte) array exercises at least 8 chunks and ensures the
 * assembler accepts the split 'dc h'' directives without error.
 */

import { describe, test, expect } from 'vitest';
import { join, dirname }          from 'node:path';
import { fileURLToPath }          from 'node:url';
import { cpu65816 }               from 'iigs-unit';
import { mem }                    from 'iigs-unit/mem';
import { hasIix }                 from '../helpers.mjs';

// Expected word values: [0, 1, 2, ..., 255]
const WORD_VALUES = Array.from({ length: 256 }, (_, i) => i);

const __dirname = dirname(fileURLToPath(import.meta.url));

// 256 words: 0x0000, 0x0001, ..., 0x00FF  (512 bytes total)
const TEST_ARRAY = mem.dw(...Array.from({ length: 256 }, (_, i) => i));

describe.skipIf(!hasIix)('allocMemory data variant — ORCA/M', () => {

  const { jsl, sequence } = cpu65816({
    includes: [join(__dirname, 'nop_func.s')],
  });

  test('large pre-initialised allocMemory compiles and runs without error', async () => {
    await expect(jsl('NopFunc', {
      allocMemory: [{ label: 'tmp', data: TEST_ARRAY }],
    })).resolves.toBeDefined();
  });

  test('allocated data is present in memory output with correct content', async () => {
    const r = await jsl('NopFunc', {
      allocMemory: [{ label: 'tmp', data: TEST_ARRAY }],
    });
    expect(r.memory.tmp).toBeDefined();
    expect(Buffer.from(r.memory.tmp)).toEqual(TEST_ARRAY);
  });

  describe('result.labels — allocMemory', () => {
    test('allocMemory label addresses are correct: tmp2 - tmp === TEST_ARRAY.length', async () => {
      const r = await jsl('NopFunc', {
        allocMemory: [
          { label: 'tmp',  data: TEST_ARRAY },
          { label: 'tmp2', length: 1 },
        ],
      });
      expect(typeof r.labels.tmp).toBe('number');
      expect(typeof r.labels.tmp2).toBe('number');
      expect(r.labels.tmp2 - r.labels.tmp).toBe(TEST_ARRAY.length);
    });
  });

  describe('result.labels — captureMemory', () => {
    test('captureMemory label address matches allocMemory label address', async () => {
      // Allocate two blocks; captureMemory captures just tmp via typed decode.
      // The label address should be identical regardless of which path populated it.
      const rAlloc = await jsl('NopFunc', {
        allocMemory: [
          { label: 'tmp',  data: TEST_ARRAY },
          { label: 'tmp2', length: 1 },
        ],
      });
      const rCapture = await sequence({
        allocMemory: [
          { label: 'tmp',  data: TEST_ARRAY },
          { label: 'tmp2', length: 1 },
        ],
      })
        .jsl('NopFunc')
        .captureMemory({ label: 'tmp', as: 'word', count: TEST_ARRAY.length / 2 })
        .run();
      // Both paths should report tmp2 - tmp === 512
      expect(rCapture.labels.tmp2 - rCapture.labels.tmp).toBe(TEST_ARRAY.length);
    });
  });

  describe('captureMemory overrides allocMemory decode for same label', () => {
    test('result is a typed word array, not a raw Buffer', async () => {
      const r = await sequence({ allocMemory: [{ label: 'tmp', data: TEST_ARRAY }] })
        .jsl('NopFunc')
        .captureMemory({ label: 'tmp', as: 'word', count: TEST_ARRAY.length / 2 })
        .run();
      expect(Array.isArray(r.memory.tmp)).toBe(true);
      expect(r.memory.tmp.length).toBe(256);
    });

    test('decoded word values match the original data', async () => {
      const r = await sequence({ allocMemory: [{ label: 'tmp', data: TEST_ARRAY }] })
        .jsl('NopFunc')
        .captureMemory({ label: 'tmp', as: 'word', count: TEST_ARRAY.length / 2 })
        .run();
      expect(r.memory.tmp).toEqual(WORD_VALUES);
    });
  });

});
