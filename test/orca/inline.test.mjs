/**
 * aunit/test/orca/inline.test.mjs
 *
 * Exercises the `inline` parameter and the object form of `includes` entries.
 * Each scenario defines the function under test via inline source rather than
 * a source file on disk, verifying the full pipeline:
 *   string in inline → temp file → copy directive → assemble → run → result
 *
 * Covers:
 *   - plain string in `inline` (shorthand)
 *   - object form `{ src, placement: 'before' }` in `inline`
 *   - object form `{ src, placement: 'after' }` in `inline`
 *   - object form `{ src: path }` in `includes` (file path with explicit placement)
 *   - per-call `inline` (snippet supplied to jsl/jsr, not to cpu65816)
 *   - builder-level and per-call inline combined in one harness
 */

import { describe, test, expect } from 'vitest';
import { join, dirname }          from 'node:path';
import { fileURLToPath }          from 'node:url';
import { cpu65816 }               from 'iigs-unit';
import { hasIix }                 from '../helpers.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Reusable inline source snippets (ORCA/M syntax).
// Each defines one small function in its own segment.
// ---------------------------------------------------------------------------
const SRC_DOUBLE = `
DoubleInline   start
               asl    a
               rtl
               end
`;

const SRC_INC = `
IncInline   start
            inc    a
            rtl
            end
`;

const SRC_DEC = `
DecInline   start
            dec    a
            rtl
            end
`;

// ---------------------------------------------------------------------------

describe.skipIf(!hasIix)('inline — ORCA/M', () => {

  describe('plain string in inline', () => {
    const { jsl } = cpu65816({ inline: [SRC_DOUBLE] });

    test('function defined inline is callable', async () => {
      const r = await jsl('DoubleInline', { A: 0x0010 });
      expect(r.A).toBe(0x0020);
    });

    test('zero input returns zero', async () => {
      const r = await jsl('DoubleInline', { A: 0x0000 });
      expect(r.A).toBe(0x0000);
    });
  });

  describe('inline object with placement: before (explicit)', () => {
    const { jsl } = cpu65816({
      inline: [{ src: SRC_DOUBLE, placement: 'before' }],
    });

    test('function defined before includes is callable', async () => {
      const r = await jsl('DoubleInline', { A: 0x0008 });
      expect(r.A).toBe(0x0010);
    });
  });

  describe('inline object with placement: after', () => {
    // NopFunc comes from a file; IncInline is placed after it.
    // Both must be reachable from the generated harness.
    const { jsl } = cpu65816({
      includes: [join(__dirname, 'nop_func.s')],
      inline:   [{ src: SRC_INC, placement: 'after' }],
    });

    test('file-based function still works', async () => {
      const r = await jsl('NopFunc', { A: 0x1234 });
      expect(r.A).toBe(0x1234);
    });

    test('after-placement inline function is callable', async () => {
      const r = await jsl('IncInline', { A: 0x000A });
      expect(r.A).toBe(0x000B);
    });
  });

  describe('includes object form { src: path } for file paths', () => {
    // Verify that a file path can be supplied as an object (enabling explicit
    // placement/order) and is treated identically to a plain string path.
    const { jsl } = cpu65816({
      includes: [{ src: join(__dirname, 'double_a.s') }],
    });

    test('file referenced via object form assembles and runs', async () => {
      const r = await jsl('DoubleA', { A: 0x0004 });
      expect(r.A).toBe(0x0008);
    });
  });

  describe('includes object form with placement: after', () => {
    // Inline snippet first (before), file second (after) — both accessible.
    const { jsl } = cpu65816({
      includes: [{ src: join(__dirname, 'nop_func.s'), placement: 'after' }],
      inline:   [SRC_INC],
    });

    test('before-placed inline function works', async () => {
      const r = await jsl('IncInline', { A: 3 });
      expect(r.A).toBe(4);
    });

    test('after-placed file function works', async () => {
      const r = await jsl('NopFunc', { A: 0xBEEF });
      expect(r.A).toBe(0xBEEF);
    });
  });

  describe('per-call inline', () => {
    // Builder has no shared sources; each call provides its own function.
    const { jsl } = cpu65816({});

    test('increment function defined per-call', async () => {
      const r = await jsl('IncInline', {
        A:      0x0005,
        inline: [SRC_INC],
      });
      expect(r.A).toBe(0x0006);
    });

    test('decrement function defined per-call', async () => {
      const r = await jsl('DecInline', {
        A:      0x0005,
        inline: [SRC_DEC],
      });
      expect(r.A).toBe(0x0004);
    });

    test('different function per call does not leak into sibling calls', async () => {
      // Two sequential calls with different per-call functions; neither should
      // see the other's inline source.
      const r1 = await jsl('IncInline', { A: 10, inline: [SRC_INC] });
      const r2 = await jsl('DecInline', { A: 10, inline: [SRC_DEC] });
      expect(r1.A).toBe(11);
      expect(r2.A).toBe(9);
    });
  });

  describe('builder and per-call inline combined', () => {
    // Builder provides one function; per-call provides a second.
    // Both must be present in the harness for the call to succeed.
    const { jsl } = cpu65816({ inline: [SRC_DOUBLE] });

    test('builder-level inline function is accessible', async () => {
      const r = await jsl('DoubleInline', { A: 0x0003 });
      expect(r.A).toBe(0x0006);
    });

    test('per-call inline adds a second function to the same harness', async () => {
      const r = await jsl('IncInline', {
        A:      0x0003,
        inline: [SRC_INC],
      });
      expect(r.A).toBe(0x0004);
    });
  });

  describe('inline with explicit order', () => {
    // Two before-placed snippets with explicit order values.
    // Both must assemble and be callable regardless of the order in which
    // they appear in the inline array.
    const { jsl } = cpu65816({
      inline: [
        { src: SRC_DEC, placement: 'before', order: 1 },
        { src: SRC_INC, placement: 'before', order: 0 },
      ],
    });

    test('lower-order snippet (IncInline, order:0) is callable', async () => {
      const r = await jsl('IncInline', { A: 7 });
      expect(r.A).toBe(8);
    });

    test('higher-order snippet (DecInline, order:1) is callable', async () => {
      const r = await jsl('DecInline', { A: 7 });
      expect(r.A).toBe(6);
    });
  });

});
