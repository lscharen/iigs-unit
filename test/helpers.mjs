/**
 * aunit/test/helpers.mjs — shared test utilities
 *
 * Re-exports the effective tool paths (env-var or default) so tests can
 * display them in skip messages, and exposes boolean skip flags for use
 * with vitest's describe.skipIf / test.skipIf.
 */
import { existsSync } from 'node:fs';

export const IIX_PATH    = process.env.IIX_EXE      ?? '';
export const MERLIN_PATH = process.env.MERLIN32_EXE ?? '';

export const hasIix    = !!IIX_PATH    && existsSync(IIX_PATH);
export const hasMerlin = !!MERLIN_PATH && existsSync(MERLIN_PATH) && hasIix;
