/**
 * test/orca/shr_screen.test.mjs
 *
 * Exercises the `as: 'shr'` captureMemory type and the AUnit_AppendMemAt
 * runtime function.  FillSHR writes a known 8-color pattern to the hardware
 * SHR screen ($E1/2000); the test captures the full 32 KB.
 *
 * Assembler: ORCA/M.
 */

import { describe, test, expect }  from 'vitest';
import { join, dirname }           from 'node:path';
import { fileURLToPath }           from 'node:url';
import { access, readFile }        from 'node:fs/promises';
import { tmpdir }                  from 'node:os';
import { cpu65816 }                from 'iigs-unit';
import { extractPalette }          from 'iigs-unit/shr2png';
import { hasIix }                  from '../helpers.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SHR_ADDR  = 0xE12000;
const SHR_KEY   = SHR_ADDR.toString(16);

describe.skipIf(!hasIix)('SHR screen capture — ORCA/M', () => {
  const { jsl } = cpu65816({
    includes: [join(__dirname, 'shr_screen.s')],
  });

  // Basic capture — raw buffer only, no PNG conversion.
  async function fillAndCapture() {
    return jsl('FillSHR', {
      captureMemory: [{ as: 'shr' }],
    });
  }

  // Capture with in-memory PNG conversion.
  async function fillAndCaptureWithPng() {
    return jsl('FillSHR', {
      captureMemory: [{ as: 'shr', png: true }],
    });
  }

  // ---------------------------------------------------------------------------
  // Raw buffer (no PNG option)
  // ---------------------------------------------------------------------------

  test('memory key holds the raw 32KB SHR buffer', async () => {
    const r = await fillAndCapture();
    const raw = r.memory[SHR_KEY];
    expect(raw).toBeInstanceOf(Buffer);
    expect(raw.length).toBe(0x8000);
  });

  test('empty images property when png is not requested', async () => {
    const r = await fillAndCapture();
    expect(Object.keys(r.images).length).toBe(0);
  });

  test('pixel column bytes starting at row 0, col 0 are black, red, green', async () => {
    const r = await fillAndCapture();
    // Pixel data starts at offset 0 ($E1/2000).  Row 0, byte 0 = $00.
    expect(r.memory[SHR_KEY][0]).toBe(0x00);
    expect(r.memory[SHR_KEY][10]).toBe(0x11);
    expect(r.memory[SHR_KEY][20]).toBe(0x22);
  });

  test('palette 0 color 1 is red', async () => {
    const r = await fillAndCapture();
    const palette = extractPalette(r.memory[SHR_KEY], 0);
    // Color 1 was set to IIgs $000F (red=15, green=0, blue=0) → #ff0000
    expect(palette[1]).toBe('#ff0000');
  });

  // ---------------------------------------------------------------------------
  // png: true — in-memory PNG, same key in r.images
  // ---------------------------------------------------------------------------

  test('png: true adds images property with PNG buffer', async () => {
    const r = await fillAndCaptureWithPng();
    expect(r.images).toBeDefined();
    expect(r.images[SHR_KEY]).toBeInstanceOf(Buffer);
  });

  test('png: true keeps raw buffer in r.memory', async () => {
    const r = await fillAndCaptureWithPng();
    const raw = r.memory[SHR_KEY];
    expect(raw).toBeInstanceOf(Buffer);
    expect(raw.length).toBe(0x8000);
  });

  test('PNG magic bytes are correct', async () => {
    const r = await fillAndCaptureWithPng();
    // PNG signature: 89 50 4E 47 0D 0A 1A 0A
    expect(r.images[SHR_KEY].readUInt32BE(0)).toBe(0x89504e47);
  });

  test('PNG output matches reference image', async () => {
    const r      = await fillAndCaptureWithPng();
    const refBuf = await readFile(join(__dirname, 'shr_screen_reference.png'));
    expect(Buffer.compare(r.images[SHR_KEY], refBuf)).toBe(0);
  });

  test('explicit address with png: true uses same key', async () => {
    const r = await jsl('FillSHR', {
      captureMemory: [{ as: 'shr', address: SHR_ADDR, png: true }],
    });
    expect(r.images[SHR_KEY].readUInt32BE(0)).toBe(0x89504e47);
  });

  // ---------------------------------------------------------------------------
  // png: 'path' — writes PNG file and populates r.images
  // ---------------------------------------------------------------------------

  test('png: <path> writes PNG file to disk', async () => {
    const outPath = join(tmpdir(), `shr_screen_test_${Date.now()}.png`);
    console.log(`Writing PNG to ${outPath}`);
    const r = await jsl('FillSHR', {
      captureMemory: [{ as: 'shr', png: outPath }],
    });
    // r.images[key] holds the PNG buffer
    expect(r.images[SHR_KEY]).toBeInstanceOf(Buffer);
    expect(r.images[SHR_KEY].readUInt32BE(0)).toBe(0x89504e47);
    // file must exist on disk
    await expect(access(outPath)).resolves.toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // Raw address capture (no as:'shr') — unchanged baseline behaviour
  // ---------------------------------------------------------------------------

  test('raw address+length capture returns Buffer of correct length', async () => {
    const r = await jsl('FillSHR', {
      captureMemory: [{ address: SHR_ADDR, length: 0x8000 }],
    });
    const raw = r.memory[SHR_KEY];
    expect(raw).toBeInstanceOf(Buffer);
    expect(raw.length).toBe(0x8000);
  });
});
