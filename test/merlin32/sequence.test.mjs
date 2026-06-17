/**
 * aunit/test/merlin32/sequence.test.mjs
 *
 * Tests for the sequence() API (Merlin32).
 * Mirrors test/orca/sequence.test.mjs.
 */

import { describe, test, expect } from 'vitest';
import { join, dirname }          from 'node:path';
import { fileURLToPath }          from 'node:url';
import { cpu65816 }               from 'iigs-unit';
import { hasMerlin }              from '../helpers.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC       = join(__dirname, 'sequence_funcs.s');

describe.skipIf(!hasMerlin)('sequence() — Merlin32', () => {

  const { sequence } = cpu65816({ includes: [SRC], assembler: 'merlin32' });

  describe('basic multi-step sequencing', () => {
    test('two calls: AddOne then Double produces (A+1)*2', async () => {
      const r = await sequence()
        .jsl('AddOne', { A: 0x0005 })   // A = 6
        .jsl('Double')                   // A = 12
        .run();
      expect(r.A).toBe(0x000C);
    });

    test('three steps: AddOne, AddOne, Double', async () => {
      const r = await sequence()
        .jsl('AddOne', { A: 0x0003 })   // A = 4
        .jsl('AddOne')                   // A = 5
        .jsl('Double')                   // A = 10
        .run();
      expect(r.A).toBe(0x000A);
    });

    test('register state flows between steps (no explicit A on step 2)', async () => {
      const r = await sequence()
        .jsl('AddOne', { A: 0x0009 })   // A = 10
        .jsl('Double')                   // A = 20
        .run();
      expect(r.A).toBe(0x0014);
    });
  });

  describe('step() helper', () => {
    function addOneTwice(seq) {
      return seq
        .jsl('AddOne')
        .jsl('AddOne');
    }

    test('step() applies a helper function inline without breaking the chain', async () => {
      const r = await sequence()
        .jsl('AddOne', { A: 0x0001 })     // A = 2
        .step(s => addOneTwice(s))         // A = 4
        .jsl('Double')                     // A = 8
        .run();
      expect(r.A).toBe(0x0008);
    });

    test('step() can appear first in a chain with register setup inside', async () => {
      const r = await sequence()
        .step(s => s.jsl('AddOne', { A: 0x0005 }))  // A = 6
        .jsl('Double')                               // A = 12
        .run();
      expect(r.A).toBe(0x000C);
    });
  });

  describe('inline steps', () => {
    test('inline can manipulate A between calls', async () => {
      const r = await sequence()
        .jsl('AddOne', { A: 0x0004 })    // A = 5
        .inline('            lda   #$0001') // override A = 1
        .jsl('Double')                    // A = 2
        .run();
      expect(r.A).toBe(0x0002);
    });
  });

  describe('captureMemory', () => {
    test('captures memory written by a sequence', async () => {
      const r = await sequence()
        .jsl('Accumulate', { A: 0x0003 })   // AccumTotal = 3
        .jsl('Accumulate', { A: 0x0004 })   // AccumTotal = 7
        .captureMemory({ label: 'AccumTotal', as: 'word' })
        .run();
      expect(r.memory.AccumTotal).toBe(7);
    });
  });

  describe('allocMemory', () => {
    test('allocMemory labels are captured after the sequence', async () => {
      const r = await sequence({
        allocMemory: [{ label: 'scratch', length: 2 }],
      })
        .jsl('AddOne',  { A: 0x000A })      // A = 11
        .inline('            sta   scratch')
        .jsl('Double')                       // A = 22
        .run();
      // scratch holds 11 (0x000B), final A is 22 (0x0016)
      expect(r.A).toBe(0x0016);
      expect(r.memory.scratch.readUInt16LE(0)).toBe(11);
    });
  });

  describe('mocks in a sequence', () => {
    test('sequence-level mock replaces the shared mock', async () => {
      const SRC_MOCK = join(__dirname, 'mock_caller.s');
      const { sequence: seqWithMock } = cpu65816({
        includes:  [SRC_MOCK],
        assembler: 'merlin32',
        mocks: { 'ExtFunc': { returns: { A: 0x0001 } } },
      });

      const r = await seqWithMock({
        mocks: { 'ExtFunc': { returns: { A: 0x00AA } } },
      })
        .jsl('MockOnce')
        .run();
      expect(r.A).toBe(0x00AA);
    });

    test('recording mock captures calls across the sequence', async () => {
      const SRC_MOCK = join(__dirname, 'mock_caller.s');
      const { sequence: seqWithMock } = cpu65816({
        includes:  [SRC_MOCK],
        assembler: 'merlin32',
      });

      const r = await seqWithMock({
        mocks: { 'ExtFunc': { returns: { A: 0x0007 }, record: true } },
      })
        .jsl('MockTwice')
        .run();
      expect(r.mocks.ExtFunc).toHaveLength(2);
      expect(r.mocks.ExtFunc[0].A).toBe(0x0000);
      expect(r.mocks.ExtFunc[1].A).toBe(0x0001);
    });
  });

});
