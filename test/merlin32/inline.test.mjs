/**
 * aunit/test/merlin32/inline.test.mjs
 *
 * Exercises the `inline` parameter and the object form of `includes` entries
 * under the Merlin32 assembler.  Merlin32 uses `put` directives, so inline
 * source is joined into the single OMF segment — no `start`/`end` wrappers.
 *
 * Mirrors the ORCA/M inline test suite; see test/orca/inline.test.mjs for
 * the full rationale of each scenario.
 */

import { describe, test, expect } from 'vitest';
import { join, dirname }          from 'node:path';
import { fileURLToPath }          from 'node:url';
import { cpu65816 }               from 'iigs-unit';
import { hasMerlin }              from '../helpers.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Reusable inline source snippets (Merlin32 syntax).
// No segment wrappers — the generated harness provides the enclosing segment.
// ---------------------------------------------------------------------------
const SRC_DOUBLE = `
DoubleInline
               asl   a
               rtl
`;

const SRC_INC = `
IncInline
               inc   a
               rtl
`;

const SRC_DEC = `
DecInline
               dec   a
               rtl
`;

// ---------------------------------------------------------------------------

describe.skipIf(!hasMerlin)('inline — Merlin32', () => {

  describe('plain string in inline', () => {
    const { jsl } = cpu65816({ inline: [SRC_DOUBLE], assembler: 'merlin32' });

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
      inline:    [{ src: SRC_DOUBLE, placement: 'before' }],
      assembler: 'merlin32',
    });

    test('function defined before includes is callable', async () => {
      const r = await jsl('DoubleInline', { A: 0x0008 });
      expect(r.A).toBe(0x0010);
    });
  });

  describe('inline object with placement: after', () => {
    const { jsl } = cpu65816({
      includes:  [join(__dirname, 'nop_func.s')],
      inline:    [{ src: SRC_INC, placement: 'after' }],
      assembler: 'merlin32',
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
    const { jsl } = cpu65816({
      includes:  [{ src: join(__dirname, 'double_a.s') }],
      assembler: 'merlin32',
    });

    test('file referenced via object form assembles and runs', async () => {
      const r = await jsl('DoubleA', { A: 0x0004 });
      expect(r.A).toBe(0x0008);
    });
  });

  describe('includes object form with placement: after', () => {
    const { jsl } = cpu65816({
      includes:  [{ src: join(__dirname, 'nop_func.s'), placement: 'after' }],
      inline:    [SRC_INC],
      assembler: 'merlin32',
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
    const { jsl } = cpu65816({ assembler: 'merlin32' });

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
      const r1 = await jsl('IncInline', { A: 10, inline: [SRC_INC] });
      const r2 = await jsl('DecInline', { A: 10, inline: [SRC_DEC] });
      expect(r1.A).toBe(11);
      expect(r2.A).toBe(9);
    });
  });

  describe('builder and per-call inline combined', () => {
    const { jsl } = cpu65816({ inline: [SRC_DOUBLE], assembler: 'merlin32' });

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
    const { jsl } = cpu65816({
      inline: [
        { src: SRC_DEC, placement: 'before', order: 1 },
        { src: SRC_INC, placement: 'before', order: 0 },
      ],
      assembler: 'merlin32',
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
