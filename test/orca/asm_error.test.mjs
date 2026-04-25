/**
 * aunit/test/orca/asm_error.test.mjs
 *
 * Verifies that a broken source file causes runGeneratedTest to throw
 * AssemblyError at the assemble step.
 * Assembler: ORCA/M.
 */

import { describe, test, expect }              from 'vitest';
import { join, dirname }                        from 'node:path';
import { fileURLToPath }                        from 'node:url';
import { runGeneratedTest,
         AssemblyError }                        from 'iigs-unit';
import { hasIix }                               from '../helpers.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

describe.skipIf(!hasIix)('Assembler error — ORCA/M', () => {
  test('runGeneratedTest with harnessFile throws AssemblyError', async () => {
    await expect(
      runGeneratedTest({ harnessFile: join(__dirname, 'asm_error.s') })
    ).rejects.toBeInstanceOf(AssemblyError);
  });

  test('AssemblyError message mentions assemble step', async () => {
    await expect(
      runGeneratedTest({ harnessFile: join(__dirname, 'asm_error.s') })
    ).rejects.toThrow(/assemble/i);
  });

  test('runGeneratedTest throws AssemblyError when include has bad syntax', async () => {
    await expect(
      runGeneratedTest({
        call:     'AsmError',
        includes: [join(__dirname, 'asm_error.s')],
      })
    ).rejects.toBeInstanceOf(AssemblyError);
  });
});
