/**
 * aunit/test/orca/mock.test.mjs
 *
 * Tests for the mocking feature (ORCA/M).
 *
 * Covers:
 *   - stub with fixed return value (returns: { A })
 *   - shorthand mock (plain number)
 *   - void stub (empty returns)
 *   - carry flag return
 *   - per-call mock override
 *   - call recording (record: true) with incoming register capture
 *   - multiple recorded calls
 */

import { describe, test, expect } from 'vitest';
import { join, dirname }          from 'node:path';
import { fileURLToPath }          from 'node:url';
import { cpu65816 }               from 'iigs-unit';
import { hasIix }                 from '../helpers.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC       = join(__dirname, 'mock_caller.s');

describe.skipIf(!hasIix)('mocks — ORCA/M', () => {

  describe('stub return values', () => {
    const { jsl } = cpu65816({
      includes: [SRC],
      mocks: { 'ExtFunc': { returns: { A: 0x0042 } } },
    });

    test('mock returns specified A value', async () => {
      const r = await jsl('MockOnce');
      expect(r.A).toBe(0x0042);
    });

    test('MockDouble uses mock return and doubles it', async () => {
      const r = await jsl('MockDouble');
      expect(r.A).toBe(0x0084);
    });
  });

  describe('shorthand mock (plain number)', () => {
    const { jsl } = cpu65816({
      includes: [SRC],
      mocks: { 'ExtFunc': 0x0010 },
    });

    test('shorthand number sets return A', async () => {
      const r = await jsl('MockOnce');
      expect(r.A).toBe(0x0010);
    });
  });

  describe('carry flag return', () => {
    const { jsl } = cpu65816({
      includes: [SRC],
      mocks: { 'ExtFunc': { returns: { A: 0x0001, carry: true } } },
    });

    test('mock returns carry set', async () => {
      const r = await jsl('MockOnce');
      expect(r.A).toBe(0x0001);
      expect(r.P & 0x01).toBe(0x01);
    });
  });

  describe('per-call override', () => {
    const { jsl } = cpu65816({
      includes: [SRC],
      mocks: { 'ExtFunc': { returns: { A: 0x0001 } } },
    });

    test('shared mock returns shared value', async () => {
      const r = await jsl('MockOnce');
      expect(r.A).toBe(0x0001);
    });

    test('per-call override replaces the shared mock value', async () => {
      const r = await jsl('MockOnce', {
        mocks: { 'ExtFunc': { returns: { A: 0x00FF } } },
      });
      expect(r.A).toBe(0x00FF);
    });
  });

  describe('call recording — single call', () => {
    const { jsl } = cpu65816({
      includes: [SRC],
      mocks: { 'ExtFunc': { returns: { A: 0x0000 }, record: true } },
    });

    test('records one call with correct incoming A', async () => {
      const r = await jsl('MockOnce', { A: 0x1234 });
      expect(r.mocks.ExtFunc).toHaveLength(1);
      expect(r.mocks.ExtFunc[0].A).toBe(0x1234);
    });

    test('incoming X is captured', async () => {
      const r = await jsl('MockOnce', { A: 0x0001, X: 0xABCD });
      expect(r.mocks.ExtFunc[0].X).toBe(0xABCD);
    });
  });

  describe('call recording — multiple calls', () => {
    const { jsl } = cpu65816({
      includes: [SRC],
      mocks: { 'ExtFunc': { returns: { A: 0x0007 }, record: true } },
    });

    test('records two calls with correct incoming A values', async () => {
      const r = await jsl('MockTwice');
      expect(r.mocks.ExtFunc).toHaveLength(2);
      expect(r.mocks.ExtFunc[0].A).toBe(0x0000);
      expect(r.mocks.ExtFunc[1].A).toBe(0x0001);
    });

    test('final return value is from second call', async () => {
      const r = await jsl('MockTwice');
      expect(r.A).toBe(0x0007);
    });
  });

  describe('r.mocks is empty object when no recording mocks', () => {
    const { jsl } = cpu65816({
      includes: [SRC],
      mocks: { 'ExtFunc': { returns: { A: 0x0001 } } },
    });

    test('r.mocks is an empty object', async () => {
      const r = await jsl('MockOnce');
      expect(r.mocks).toEqual({});
    });
  });

});
