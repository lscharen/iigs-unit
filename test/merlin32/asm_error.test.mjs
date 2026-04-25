/**
 * aunit/test/merlin32/asm_error.test.mjs
 *
 * Verifies that a broken Merlin32 source causes runGeneratedTest to throw
 * AssemblyError.  Merlin32 assembles and links in one step, so an undefined
 * label fails during that step.
 */

import { describe, test, expect }              from 'vitest';
import { join, dirname }                        from 'node:path';
import { fileURLToPath }                        from 'node:url';
import { runGeneratedTest,
         AssemblyError }                        from 'iigs-unit';
import { hasMerlin }                            from '../helpers.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

describe.skipIf(!hasMerlin)('Assembly error — Merlin32', () => {
  test('runGeneratedTest with harnessFile throws AssemblyError', async () => {
    await expect(
      runGeneratedTest({ harnessFile: join(__dirname, 'asm_error.s'), assembler: 'merlin32' })
    ).rejects.toBeInstanceOf(AssemblyError);
  });

  test('AssemblyError message mentions merlin32 assemble step', async () => {
    await expect(
      runGeneratedTest({ harnessFile: join(__dirname, 'asm_error.s'), assembler: 'merlin32' })
    ).rejects.toThrow(/merlin32 assemble/i);
  });

  test('runGeneratedTest throws AssemblyError for bad include', async () => {
    await expect(
      runGeneratedTest({
        assembler: 'merlin32',
        call:      'Main',
        includes:  [join(__dirname, 'asm_error.s')],
      })
    ).rejects.toBeInstanceOf(AssemblyError);
  });
});
