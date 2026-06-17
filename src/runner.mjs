/**
 * aunit/runner.mjs  -  AUnit test runner
 *
 * Primary entry point:
 *
 *   runGeneratedTest(config, opts)
 *     Builds the test harness automatically from a JS description of the test
 *     environment (registers, memory setup, memory capture) and runs it.
 *     Pass config.harnessFile to supply a hand-written harness source file
 *     instead of generating one; the library appends the necessary lib
 *     includes (aunit.s / io.s) so the custom file need not reference them.
 *     Any additional user includes can still be listed in config.includes.
 *     Supports both ORCA/M (default) and Merlin32 assemblers.
 *
 * Assembler selection:
 *   Pass  opts.assembler = 'orca'     (default) for ORCA/M via iix assemble/link.
 *   Pass  opts.assembler = 'merlin32' for Merlin32 — produces OMF in one step.
 *   For runGeneratedTest, assembler may also live in config.assembler.
 *
 * ORCA/M build artifacts:
 *   ALL artifacts (generated .s, .ROOT, .A, exe, out.dat) live in a single
 *   OS temp directory.  Copy directives use absolute Windows paths so the
 *   assembler can locate library files regardless of cwd.  The temp directory
 *   is deleted on completion.
 *
 * Merlin32 build artifacts:
 *   A generated link file (TYP S16, DSK <exe>, ASM <source>) is written to
 *   tmpDir.  Merlin32 assembles and links in one step, writing the OMF to
 *   the absolute path given by DSK.  iix then runs the OMF.  The entire
 *   tmpDir is deleted on completion.
 *
 * Result object:
 *   result.ok          boolean  true if status byte is 0
 *   result.status      number   raw status byte from header
 *   result.registers   object   { A, X, Y, P, DP, SP, DBR, K } (numbers)
 *   result.memory[]    array    [{ bank, address, data: Buffer }]
 *   result.values{}    object   { name: value } from 'V' records
 *   result.raw         Buffer   the complete out.dat binary
 */

import { execFile }                          from 'node:child_process';
import { promisify }                         from 'node:util';
import { readFile, writeFile, unlink,
         mkdtemp, rm }                       from 'node:fs/promises';
import { tmpdir }                            from 'node:os';
import { fileURLToPath }                     from 'node:url';
import { dirname, basename, join,
         resolve, relative }                 from 'node:path';
import { parseResult }                       from './parser.mjs';

const execFileP = promisify(execFile);

// Retry wrapper for temp-directory deletion.
// On Windows, AV software or the OS can briefly hold file handles on the
// freshly-written artifacts (exe, out.dat) after the child process exits,
// causing rm() to fail with ENOTEMPTY even with recursive:true.  Three
// retries with linear backoff cover all practical cases without slowing tests.
async function _rmRetry(dir, retries = 3, baseMs = 100) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt === retries || !['ENOTEMPTY', 'EBUSY', 'EPERM', 'EACCES'].includes(err.code)) throw err;
      await new Promise(r => setTimeout(r, baseMs * (attempt + 1)));
    }
  }
}

// GoldenGate exits with this code when a program terminates via the normal
// BRK #0 at ff/ff01 (the launcher's return address trap).  Treat it as a
// successful run and check for out.dat instead of throwing.
const IIX_NORMAL_EXIT = 4294967294; // 0xFFFFFFFE = -2 as uint32

// iigs-unit invokes Windows executables (iix.exe, Merlin32.exe) and relies on
// Windows-format paths throughout.  Running under WSL (Linux Node.js) causes
// path translation failures because Windows processes cannot resolve Linux
// /tmp or /mnt/c/... paths passed as command-line arguments.
// Run the test suite with Windows Node.js (e.g. from PowerShell or cmd.exe).
if (process.platform === 'linux') {
  let isWsl = false;
  try {
    const v = (await import('node:fs')).readFileSync('/proc/version', 'utf8');
    isWsl = /microsoft|wsl/i.test(v);
  } catch { /* not WSL */ }
  if (isWsl) {
    throw new Error(
      'iigs-unit must be run with Windows Node.js, not WSL Linux Node.js.\n' +
      'Open a PowerShell or cmd.exe prompt, cd to the project directory, and run npm test there.\n' +
      'The .env file should use Windows paths (e.g. IIX_EXE="C:\\\\Program Files (x86)\\\\GoldenGate\\\\iix.exe").'
    );
  }
}

// Resolve tool paths from env vars.  IIX_EXE and MERLIN32_EXE must be set
// in the environment (e.g. via a .env file loaded by the test runner config).
// IMPORTANT: do not use the name GOLDEN_GATE — that variable is read by
// GoldenGate (iix) itself and overriding it breaks the emulator.
const IIX = process.env.IIX_EXE;
if (!IIX) throw new Error('Environment variable IIX_EXE is not set.');
const MERLIN32 = process.env.MERLIN32_EXE;
if (!MERLIN32) throw new Error('Environment variable MERLIN32_EXE is not set.');

// Default address of the Apple IIgs hardware SHR screen.
const SHR_ADDR = 0xE12000;

// Resolved once at module load time.
const _runnerDir      = dirname(fileURLToPath(import.meta.url));
const MERLIN32_MACROS = resolve(_runnerDir, '..', 'macros');

// ---------------------------------------------------------------------------
// _normAbsPath — canonicalise a user-supplied absolute include path.
//
// Handles the URL.pathname format that vitest's `new URL(...).pathname` emits
// on Windows: '/C:/some/path' → 'C:\...' (leading slash from URL)
// and the path.join artifact: '\C:\some\path' → 'C:\...' (backslash from join).
// ---------------------------------------------------------------------------
function _normAbsPath(p) {
  const first = p.charCodeAt(0);
  if ((first === 47 || first === 92) && /^[A-Za-z]:/.test(p.slice(1))) p = p.slice(1);
  return resolve(p);
}

// ---------------------------------------------------------------------------
// _resolveAllSources — resolve mixed file-path / inline-snippet source lists
//
// `includes` entries:
//   string                              — file path, default placement 'before'
//   { src: string, placement?, order? } — file path with explicit positioning
//
// `inlineItems` entries:
//   string                              — literal assembly source, placement 'before'
//   { src: string, placement?, order? } — literal assembly source with explicit positioning
//
// Sorting within each placement group:
//   'before': items without an explicit order sort to the HEAD  (key = -Infinity)
//   'after':  items without an explicit order sort to the TAIL  (key = +Infinity)
// Array.prototype.sort is stable, so relative insertion order is preserved when
// two items share the same effective key.
//
// Inline snippets are written to numbered temp files inside tmpDir.
// File paths (from both sources) are canonicalised via _normAbsPath.
//
// Returns { beforePaths, afterPaths } — absolute paths in their final order.
// ---------------------------------------------------------------------------
async function _resolveAllSources(includes, inlineItems, tmpDir, genName) {
  // Normalise includes entries: both string and object forms carry a file path in `src`.
  const fromIncludes = includes.map(item =>
    typeof item === 'string'
      ? { placement: 'before', _path: _normAbsPath(item) }
      : { placement: item.placement ?? 'before', order: item.order, _path: _normAbsPath(item.src) }
  );

  // Normalise inline entries: string or object → literal source code.
  const fromInline = (inlineItems || []).map(item =>
    typeof item === 'string'
      ? { placement: 'before', _src: item }
      : { placement: item.placement ?? 'before', order: item.order, _src: item.src }
  );

  // Inline items are kept separate from file includes so that placement semantics
  // work as documented: inline 'before' items precede the user includes, and
  // inline 'after' items follow them.  Within each inline group, items are
  // sorted by their explicit `order` value; the file includes preserve their
  // original order (stable insert between the two inline groups).
  const inlineBefore = fromInline.filter(i => (i.placement ?? 'before') === 'before');
  const inlineAfter  = fromInline.filter(i => i.placement === 'after');
  const inclBefore   = fromIncludes.filter(i => (i.placement ?? 'before') === 'before');
  const inclAfter    = fromIncludes.filter(i => i.placement === 'after');

  inlineBefore.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  inlineAfter.sort( (a, b) => (a.order ?? 0) - (b.order ?? 0));

  const before = [...inlineBefore, ...inclBefore];
  const after  = [...inclAfter,   ...inlineAfter];

  const writePaths = async (items, prefix) => {
    const paths = [];
    let idx = 0;
    for (const item of items) {
      if (item._path !== undefined) {
        paths.push(item._path);
      } else {
        const p = join(tmpDir, `${genName}_${prefix}${idx++}.s`);
        await writeFile(p, item._src, 'utf8');
        paths.push(p);
      }
    }
    return paths;
  };

  return {
    beforePaths: await writePaths(before, 'ib'),
    afterPaths:  await writePaths(after,  'ia'),
  };
}

// ---------------------------------------------------------------------------
// _runTest — private core (ORCA/M): assemble, link, execute, parse
//
// absSource  absolute path to the .s source file
// sourceDir  directory where assembler is invoked (cwd); .ROOT/.A land here
// tmpDir     directory where exe and out.dat land; also iix execution cwd
// ---------------------------------------------------------------------------
async function _runTest(absSource, sourceDir, tmpDir, opts = {}) {
  const {
    trace   = false,
    outFile = 'out.dat',
  } = opts;

  const base    = basename(absSource, '.s');
  const objRoot = join(sourceDir, base + '.ROOT');
  const objA    = join(sourceDir, base + '.A');
  const exePath = join(tmpDir,    base + '.aunit');
  const outPath = join(tmpDir,    outFile);

  try {
    // --- assemble ---
    // cwd = sourceDir so relative `copy` paths inside the .s resolve correctly.
    try {
      await execFileP(IIX, ['assemble', '-P', absSource], { cwd: sourceDir });
    } catch (err) {
      throw new AssemblyError(`assemble failed: ${err.stderr || err.message}`);
    }

    // --- link ---
    // KEEP= is an absolute path so the executable lands in tmpDir.
    try {
      await execFileP(IIX, ['link', base, `KEEP=${exePath}`], { cwd: sourceDir });
    } catch (err) {
      throw new AssemblyError(`link failed: ${err.stderr || err.message}`);
    }

    // --- execute ---
    // cwd = tmpDir so out.dat is written there, not into the source tree.
    const iixArgs = trace ? ['--trace-gsos', exePath] : [exePath];

    let iixExitCode = 0;
    let iixError    = null;
    try {
      await execFileP(IIX, iixArgs, { cwd: tmpDir });
    } catch (err) {
      iixExitCode = err.code;
      iixError    = err;
    }

    // --- read and parse ---
    // Check for out.dat before reporting execution failures: a harness that
    // crashes without writing out.dat should surface as a missing-results error.
    let raw;
    try {
      raw = await readFile(outPath);
    } catch (err) {
      if (iixError && iixExitCode !== IIX_NORMAL_EXIT) {
        throw new AssemblyError(
          `out.dat not found — did the harness call AUnit_WriteResults? ` +
          `iix exit ${iixExitCode} (${iixError.message})`
        );
      }
      throw new AssemblyError(
        `out.dat not found — did the harness call AUnit_WriteResults? ` +
        `iix exit ${iixExitCode} (${err.message})`
      );
    }

    if (iixError && iixExitCode !== IIX_NORMAL_EXIT) {
      throw new AssemblyError(
        `execution failed (exit ${iixExitCode}): ${iixError.stderr || iixError.message}`
      );
    }

    const result = parseResult(raw);
    result.raw   = raw;
    return result;

  } finally {
    // Always remove object files; Promise.allSettled silently ignores missing files.
    await Promise.allSettled([unlink(objRoot), unlink(objA)]);
  }
}

// ---------------------------------------------------------------------------
// _runTestMerlin32 — private core (Merlin32): assemble+link in one step
//
// absSource  absolute path to the master .s source file
// sourceDir  cwd for Merlin32 (affects relative PUT paths in the source)
// tmpDir     where the link file and out.dat land; also iix execution cwd
//
// The DSK directive uses a bare filename (no path) so Merlin32 writes the
// OMF to its own cwd (sourceDir).  This avoids ProDOS path validation on
// every Windows path component, which would reject any component containing
// characters illegal in ProDOS names (e.g. dashes in temp-dir suffixes).
// ---------------------------------------------------------------------------
async function _runTestMerlin32(absSource, sourceDir, tmpDir, opts = {}) {
  const {
    trace   = false,
    outFile = 'out.dat',
  } = opts;

  const rawBase  = basename(absSource, '.s');
  // ProDOS: 15-char max, only letters/numbers/dots.  '.aunit' = 6 chars → stem ≤ 8.
  const proBase  = rawBase.replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'iigs-unit';
  const exeName  = proBase + '.aunit';
  // DSK with a bare filename is resolved relative to the link file, which lives
  // in tmpDir — so the OMF lands in tmpDir regardless of the Merlin32 CWD.
  const exePath  = join(tmpDir, exeName);
  const linkPath = join(tmpDir, `_link_${rawBase}.s`);
  const outPath  = join(tmpDir, outFile);

  // Segment 2: AUnit runtime in its own segment so the test segment and the
  // AUnit capture buffer can each use the full 64KB-per-segment limit.
  const aunitS      = resolve(_runnerDir, 'lib', 'aunit.merlin.s');
  const ioS         = resolve(_runnerDir, 'lib', 'io.merlin.s');
  const putRel      = (abs) => relative(tmpDir, abs).replace(/\\/g, '/');
  const aunitSegPath = join(tmpDir, `_au_${rawBase}.s`);
  const aunitSegSrc = [
    '* AUnit runtime segment — do not edit',
    '            rel',
    '            mx    %00',
    '',
    `            put   ${putRel(aunitS)}`,
    `            put   ${putRel(ioS)}`,
  ].join('\n') + '\n';
  await writeFile(aunitSegPath, aunitSegSrc, 'utf8');

  // Link file: two segments — test code first, AUnit runtime second.
  // DSK is a bare filename so Merlin32 resolves it relative to the link file
  // (in tmpDir) without validating intermediate Windows path components as
  // ProDOS names.
  const linkSource = [
    '* Auto-generated AUnit link file — do not edit',
    '            TYP   S16',
    `            DSK   ${exeName}`,
    `            ASM   ${absSource}`,
    `            ASM   ${aunitSegPath}`,
  ].join('\n') + '\n';

  await writeFile(linkPath, linkSource, 'utf8');

  // --- assemble + link (one Merlin32 invocation) ---
  // cwd = sourceDir so relative PUT paths in the source file resolve correctly.
  // The bare DSK filename is resolved relative to the link file (in tmpDir).
  try {
    await execFileP(MERLIN32, [MERLIN32_MACROS, linkPath], { cwd: sourceDir });
  } catch (err) {
    throw new AssemblyError(
      `merlin32 assemble failed:\n${err.stdout || ''}\n${err.stderr || err.message}`
    );
  }

  // --- execute ---
  // cwd = tmpDir so out.dat is written there, not into sourceDir.
  // exePath is absolute so iix finds the OMF regardless of its cwd.
  const iixArgs = trace ? ['--trace-gsos', exePath] : [exePath];

  let iixExitCode = 0;
  let iixError    = null;
  try {
    await execFileP(IIX, iixArgs, { cwd: tmpDir });
  } catch (err) {
    iixExitCode = err.code;
    iixError    = err;
  }

  // --- read and parse ---
  // Check for out.dat before reporting execution failures: a harness that
  // crashes without writing out.dat should surface as a missing-results error.
  let raw;
  try {
    raw = await readFile(outPath);
  } catch (err) {
    if (iixError && iixExitCode !== IIX_NORMAL_EXIT) {
      throw new AssemblyError(
        `out.dat not found — did the harness call AUnit_WriteResults? ` +
        `iix exit ${iixExitCode} (${iixError.message})`
      );
    }
    throw new AssemblyError(
      `out.dat not found — did the harness call AUnit_WriteResults? ` +
      `iix exit ${iixExitCode} (${err.message})`
    );
  }

  if (iixError && iixExitCode !== IIX_NORMAL_EXIT) {
    throw new AssemblyError(
      `execution failed (exit ${iixExitCode}): ${iixError.stderr || iixError.message}`
    );
  }

  const result = parseResult(raw);
  result.raw   = raw;
  return result;
}

// ---------------------------------------------------------------------------
// runGeneratedTest — auto-generated or custom harness
// ---------------------------------------------------------------------------

/**
 * Generate a test harness from a JS description, assemble it, run it,
 * and return the parsed AUNT result.
 *
 * All artifacts (generated .s, exe, out.dat) are written to an OS temp
 * directory and deleted on completion.  Nothing is written into the source
 * tree.  Include paths use absolute Windows paths so that library files
 * resolve correctly regardless of cwd.
 *
 * @param {object} config
 *
 * @param {string}   config.assembler
 *   'orca' (default) or 'merlin32'.  Selects the assembler and the syntax
 *   used in the generated harness.
 *
 * @param {string}   config.call
 *   Assembly label of the function under test.  Must be defined in one of
 *   the included source files (or their transitive includes).
 *
 * @param {Array}    [config.includes=[]]
 *   Source files included with the harness.  Each entry is one of:
 *     string                               — absolute path to a .s file (default placement 'before')
 *     { src: string, placement?, order? }  — path with explicit placement and sort order
 *   ORCA/M: included via `copy` directives.
 *   Merlin32: included via `put` directives.
 *
 * @param {Array}    [config.inline=[]]
 *   Inline assembly snippets merged into the source list alongside `includes`.
 *   Each entry is one of:
 *     string                               — literal assembly source (default placement 'before')
 *     { src: string, placement?, order? }  — literal source with explicit positioning
 *   placement 'before' sorts before the `includes` files (default); 'after' sorts after.
 *   Items without an explicit order go to the head of 'before' or tail of 'after'.
 *   Plain strings in `inline` are source code, not file paths.
 *
 * @param {object}   [config.registers={}]
 *   Initial 16-bit CPU register values: { A?, X?, Y? }.
 *
 * @param {Array}    [config.memory=[]]
 *   Memory regions to pre-populate before the call.  Each entry:
 *   { label: string, offset?: number, data: Buffer | number[] }
 *
 * @param {Array}    [config.captureMemory=[]]
 *   Memory regions to snapshot after the call.  Each entry:
 *   { label: string, offset?: number, length: number }
 *
 * @param {object}   [opts]  Same options as runAssemblyTest.
 * @returns {Promise<object>}
 */
export async function runGeneratedTest(config, opts = {}) {
  const {
    assembler     = 'orca',
    harnessFile,
    call,
    callMode      = 'jsl',
    includes      = [],
    inline        = [],
    registers     = {},
    memory        = [],
    captureMemory = [],
    allocMemory   = [],
  } = config;

  if (!call && !harnessFile) throw new Error('runGeneratedTest: config.call or config.harnessFile is required');

  const { keepArtifacts = false } = opts;

  const tmpDir = await mkdtemp(join(tmpdir(), 'au'));

  // Unique suffix to avoid collisions when tests run sequentially.
  const suffix  = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const genName = `_aunit_${suffix}`;

  try {
    if (assembler === 'merlin32') {
      return await _runGeneratedMerlin32(
        { harnessFile, call, callMode, includes, inline, registers, memory, captureMemory, allocMemory },
        genName, tmpDir, opts
      );
    }
    return await _runGeneratedOrca(
      { harnessFile, call, callMode, includes, inline, registers, memory, captureMemory, allocMemory },
      genName, tmpDir, opts
    );
  } finally {
    if (keepArtifacts) {
      console.log(`[aunit] artifacts kept in: ${tmpDir}`);
    } else {
      await _rmRetry(tmpDir);
    }
  }
}

// ---------------------------------------------------------------------------
// _emitRegSetup — emit register-initialisation instructions (assembler-neutral)
//
// Registers whose value is undefined are silently skipped.
// Order is mandatory for correctness:
//   DP  — tcd clobbers nothing else
//   DBR — pha+plb (net −1 to SP; must precede any TCS so the adjusted value
//          is correct)
//   SP  — tcs; if P is also set the stored value is pre-adjusted by +1 so
//          that the subsequent plp leaves SP at exactly the requested value
//   X, Y — ldx / ldy (order between them doesn't matter)
//   P push — lda #<P_value>; pha  (P in low byte; pha pushes low byte on top)
//   A  — lda #<A_value>  (loaded after P is staged so A is correct at call)
//   P pop  — plp  (final act before the call; may change M/X width bits)
//
// indent  leading whitespace string that matches the surrounding column style
// emit    the generator's emit(...lines) function
// ---------------------------------------------------------------------------
function _emitRegSetup(registers, indent, emit, assembler = 'orca') {
  const { A, X, Y, DP, DBR, SP, P } = registers;
  if ([A, X, Y, DP, DBR, SP, P].every(v => v === undefined)) return;

  const i    = indent;
  const hex4 = (n) => `$${(n & 0xFFFF).toString(16).padStart(4, '0').toUpperCase()}`;
  // String values are treated as assembly label names (load address of label).
  const regVal = (v) => (typeof v === 'string') ? v : hex4(v);

  emit('* --- register setup ---');

  if (DP !== undefined)
    emit(`${i}lda   #${hex4(DP)}`, `${i}tcd`);

  if (SP !== undefined)
    emit(`${i}lda   #${hex4(SP)}`, `${i}tcs`);

  // Push P first (deepest), then DBR (on top).  Each uses a sep/rep pair so
  // only 1 byte is pushed.  Value is loaded into A while M=0 so that the
  // assembler generates a 2-byte immediate rather than a 3-byte one.
  // ORCA/M: bracket sep/rep with longa on/off so the assembler tracks width.
  if (P !== undefined) {
    if (assembler === 'orca')
      emit(`${i}lda   #${hex4(P & 0xFF)}`, `${i}sep   #$20`, `${i}longa off`, `${i}pha`, `${i}rep   #$20`, `${i}longa on`);
    else
      emit(`${i}lda   #${hex4(P & 0xFF)}`, `${i}sep   #$20`, `${i}pha`, `${i}rep   #$20`);
  }

  if (DBR !== undefined) {
    if (assembler === 'orca')
      emit(`${i}lda   #${hex4(DBR & 0xFF)}`, `${i}sep   #$20`, `${i}longa off`, `${i}pha`, `${i}rep   #$20`, `${i}longa on`);
    else
      emit(`${i}lda   #${hex4(DBR & 0xFF)}`, `${i}sep   #$20`, `${i}pha`, `${i}rep   #$20`);
  }

  if (X !== undefined) emit(`${i}ldx   #${regVal(X)}`);
  if (Y !== undefined) emit(`${i}ldy   #${regVal(Y)}`);
  if (A !== undefined) emit(`${i}lda   #${regVal(A)}`);

  emit('');
}

// ---------------------------------------------------------------------------
// _emitMxTransition — emit sep/rep and assembler directives to change the
// M/X processor flags between two mx states.
//
// mx encoding:  bit 1 = M flag (0 = 16-bit A,   1 = 8-bit A)
//               bit 0 = X flag (0 = 16-bit X/Y, 1 = 8-bit X/Y)
//
// When `from === to` nothing is emitted.  The caller is responsible for
// ensuring the runtime state matches `from` before calling this.
// ---------------------------------------------------------------------------
function _emitMxTransition(from, to, indent, emit, assembler) {
  if (from === to) return;
  const fromM = (from >> 1) & 1, fromX = from & 1;
  const toM   = (to   >> 1) & 1, toX   = to   & 1;
  let sepMask = 0, repMask = 0;
  if ( toM && !fromM) sepMask |= 0x20;
  if ( toX && !fromX) sepMask |= 0x10;
  if (!toM &&  fromM) repMask |= 0x20;
  if (!toX &&  fromX) repMask |= 0x10;
  const hex2 = n => `$${n.toString(16).padStart(2, '0').toUpperCase()}`;
  if (sepMask) {
    emit(`${indent}sep   #${hex2(sepMask)}`);
    if (assembler === 'orca') {
      if (sepMask & 0x20) emit(`${indent}longa off`);
      if (sepMask & 0x10) emit(`${indent}longi off`);
    }
  }
  if (repMask) {
    emit(`${indent}rep   #${hex2(repMask)}`);
    if (assembler === 'orca') {
      if (repMask & 0x20) emit(`${indent}longa on`);
      if (repMask & 0x10) emit(`${indent}longi on`);
    }
  }
  if (assembler === 'merlin32') {
    emit(`${indent}mx    %${to.toString(2).padStart(2, '0')}`);
  }
}

// ---------------------------------------------------------------------------
// _emitSequenceStep — emit assembly for one sequence builder step.
//
// Handles mx mode transitions and register setup for .jsl()/.jsr() steps,
// and verbatim emission for .inline() steps.
//
// Returns the new lastMx (the runtime mode after this step completes).
//
// Register loads always happen in 16-bit mode (rep #$30), then the mx
// transition to the target mode is emitted after the loads but before the
// call.  This keeps _emitRegSetup unchanged and avoids immediate-size issues
// with 8-bit A register loads.
//
// Target mx resolution:
//   - If step specifies P: plp sets the mode; target is derived from P bits.
//   - If step specifies mx: that is the target.
//   - Otherwise: inherit lastMx (mode flows through).
// ---------------------------------------------------------------------------
function _emitSequenceStep(step, lastMx, indent, emit, assembler) {
  const { type, label, cfg, src, opts } = step;

  if (type === 'inline') {
    const lines = typeof src === 'string' ? src.split('\n') : [src];
    for (const line of lines) emit(line);
    return (opts && opts.mx !== undefined) ? opts.mx : lastMx;
  }

  // jsl or jsr step
  const { A, X, Y, DP, DBR, SP, P, mx } = cfg ?? {};
  const hasRegs = [A, X, Y, DP, DBR, SP, P].some(v => v !== undefined);

  // Determine the mx state that will be active when the call executes.
  // If P is specified, plp sets M and X from P's bits; derive target from them.
  let targetMx;
  if (P !== undefined) {
    targetMx = (((P >> 5) & 1) << 1) | ((P >> 4) & 1);
  } else {
    targetMx = mx !== undefined ? mx : lastMx;
  }

  if (hasRegs) {
    // Always perform register loads in 16-bit mode.
    if (lastMx !== 0) _emitMxTransition(lastMx, 0, indent, emit, assembler);
    _emitRegSetup({ A, X, Y, DP, DBR, SP, P }, indent, emit, assembler);
    // plp (below) will set the mode when P is specified; otherwise apply
    // the target mx transition after the loads.
    if (P === undefined && targetMx !== 0) {
      _emitMxTransition(0, targetMx, indent, emit, assembler);
    }
  } else if (targetMx !== lastMx) {
    _emitMxTransition(lastMx, targetMx, indent, emit, assembler);
  }

  if (DBR !== undefined) emit(`${indent}plb`);
  if (P   !== undefined) emit(`${indent}plp`);
  emit(`${indent}${type}   ${label}`);
  emit('');

  return targetMx;
}

// ---------------------------------------------------------------------------
// _runGeneratedOrca — generate and run an ORCA/M harness
// ---------------------------------------------------------------------------
async function _runGeneratedOrca(config, genName, tmpDir, opts) {
  const { harnessFile, call, callMode = 'jsl', includes, inline, registers, memory, captureMemory, allocMemory } = config;

  const aunitS = join(_runnerDir, 'lib', 'aunit.s');
  const ioS    = join(_runnerDir, 'lib', 'io.s');

  // Normalize an absolute path to forward slashes for ORCA/M copy directives.
  const copyPath = (p) => p.replace(/\\/g, '/');

  const { beforePaths, afterPaths } = await _resolveAllSources(includes, inline, tmpDir, genName);

  if (harnessFile) {
    const harnessContent = await readFile(harnessFile, 'utf8');
    const appended = [];
    for (const p of beforePaths) appended.push(`        copy   ${copyPath(p)}`);
    for (const p of afterPaths)  appended.push(`        copy   ${copyPath(p)}`);
    appended.push(`        copy   ${copyPath(aunitS)}`);
    appended.push(`        copy   ${copyPath(ioS)}`);
    const source  = harnessContent.trimEnd() + '\n' + appended.join('\n') + '\n';
    const genPath = join(tmpDir, genName + '.s');
    await writeFile(genPath, source, 'utf8');
    return await _runTest(genPath, tmpDir, tmpDir, opts);
  }

  const hex4     = (n) => `$${(n & 0xFFFF).toString(16).padStart(4, '0').toUpperCase()}`;
  const addrExpr = (label, offset = 0) => offset === 0 ? label : `${label}+${offset}`;

  const lines = [];
  const emit  = (...strs) => lines.push(...strs);

  emit(
    '* Auto-generated AUnit harness — do not edit',
    `* call: ${call}`,
    '',
    '        org    $020000',
    'Main    start',
    '',
    '        clc',
    '        xce                    ; native mode',
    '        rep    #$30            ; 16-bit A and X/Y',
    '        longa  on',
    '        longi  on',
    '',
    '        phk',
    '        plb                    ; DBR = program bank ($02)',
    '',
    '        jsl    AUnit_Init',
    '',
  );

  _emitRegSetup(registers, '        ', emit);

  memory.forEach((item, i) => {
    const offset = item.offset ?? 0;
    const data   = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data);
    if (data.length === 0) return;
    emit(
      `* --- memory setup ${i}: ${addrExpr(item.label, offset)} (${data.length} bytes) ---`,
      `        lda    #${data.length - 1}`,
      `        ldx    #_AUSetup${i}`,
      `        ldy    #${addrExpr(item.label, offset)}`,
      `        mvn    ${item.label},_AUSetup${i}`,
      '',
    );
  });

  emit('* --- call ---');
  if (registers.DBR !== undefined) emit('        plb');
  if (registers.P   !== undefined) emit('        plp');
  emit(
    `        ${callMode}    ${call}`,
    '',
    '* --- capture registers ---',
    '        php',
    '        phk',
    '        plb',
    '        rep    #$30',
    '        longa  on',
    '        longi  on',
    '        jsl    AUnit_CaptureRegs',
    '',
  );

  captureMemory.forEach((item, i) => {
    if (item.address !== undefined) {
      const bank  = (item.address >>> 16) & 0xFF;
      const lo    = item.address & 0xFFFF;
      const bankS = `$${bank.toString(16).padStart(2, '0').toUpperCase()}`;
      const loS   = `$${lo.toString(16).padStart(4, '0').toUpperCase()}`;
      emit(
        `* --- capture memory ${i}: ${bankS}/${loS.slice(1)} (${item.length} bytes) ---`,
        `        lda    #${loS}`,
        `        ldx    #${item.length}`,
        `        ldy    #${bankS}`,
        '        jsl    AUnit_AppendMemAt',
        '',
      );
    } else {
      const offset = item.offset ?? 0;
      emit(
        `* --- capture memory ${i}: ${addrExpr(item.label, offset)} (${item.length} bytes) ---`,
        `        lda    #${addrExpr(item.label, offset)}`,
        `        ldx    #${item.length}`,
        '        jsl    AUnit_AppendMem',
        '',
      );
    }
  });

  emit(
    '        jsl    AUnit_WriteResults',
    '        rtl',
    '',
  );

  memory.forEach((item, i) => {
    const data = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data);
    if (data.length === 0) return;
    emit(..._hexLinesOrca(`_AUSetup${i}`, data));
  });

  allocMemory.forEach(item => {
    if (item.data) {
      emit(..._hexLinesOrca(`${item.label}   `, item.data));
    } else {
      emit(`${item.label}    ds    ${item.length}`);
    }
  });

  emit(
    '',
    '        end',
    '',
  );

  for (const p of beforePaths) emit(`        copy   ${copyPath(p)}`);
  for (const p of afterPaths)  emit(`        copy   ${copyPath(p)}`);
  emit(
    `        copy   ${copyPath(aunitS)}`,
    `        copy   ${copyPath(ioS)}`,
  );

  const source  = lines.join('\n') + '\n';
  const genPath = join(tmpDir, genName + '.s');
  await writeFile(genPath, source, 'utf8');

  return await _runTest(genPath, tmpDir, tmpDir, opts);
}

// ---------------------------------------------------------------------------
// _runGeneratedMerlin32 — generate and run a Merlin32 harness
// ---------------------------------------------------------------------------
async function _runGeneratedMerlin32(config, genName, tmpDir, opts) {
  const { harnessFile, call, callMode = 'jsl', includes, inline, registers, memory, captureMemory, allocMemory } = config;

  // Merlin32 resolves PUT paths relative to the primary source file's directory,
  // which is tmpDir (where the generated harness lives).  Use forward-slash
  // relative paths from tmpDir so no drive-letter prefix appears in any path
  // Merlin32's ProDOS layer must parse.
  const putPath = (absPath) => relative(tmpDir, absPath).replace(/\\/g, '/');

  const { beforePaths, afterPaths } = await _resolveAllSources(includes, inline, tmpDir, genName);

  if (harnessFile) {
    const harnessContent = await readFile(harnessFile, 'utf8');
    const appended = [];
    for (const p of beforePaths) appended.push(`            put   ${putPath(p)}`);
    for (const p of afterPaths)  appended.push(`            put   ${putPath(p)}`);
    // Auto-inject EXT declarations after the REL directive so the harness can
    // reference AUnit_* symbols from the runtime segment without needing to
    // declare them manually.
    const extBlock = [
      '            ext   AUnit_Init',
      '            ext   AUnit_CaptureRegs',
      '            ext   AUnit_AppendMem',
      '            ext   AUnit_AppendMemAt',
      '            ext   AUnit_AppendValue',
      '            ext   AUnit_WriteResults',
      '            ext   AUnit_Fail',
      '            ext   AUnit_RecordCall',
      '            ext   _AU_MkRegs',
    ].join('\n');
    const source  = harnessContent.trimEnd()
      .replace(/^(\s*rel\b[^\n]*)/im, `$1\n${extBlock}`)
      + '\n' + appended.join('\n') + '\n';
    const genPath = join(tmpDir, genName + '.s');
    await writeFile(genPath, source, 'utf8');
    return await _runTestMerlin32(genPath, tmpDir, tmpDir, opts);
  }

  const hex4     = (n) => `$${(n & 0xFFFF).toString(16).padStart(4, '0').toUpperCase()}`;
  const addrExpr = (label, offset = 0) => offset === 0 ? label : `${label}+${offset}`;

  const lines = [];
  const emit  = (...strs) => lines.push(...strs);

  emit(
    '* Auto-generated AUnit harness — do not edit',
    `* call: ${call}`,
    '',
    '            rel                      ; relocatable OMF segment',
    '            mx    %00                ; 16-bit A and X/Y',
    '',
    '* External references — AUnit runtime lives in its own segment below.',
    '            ext   AUnit_Init',
    '            ext   AUnit_CaptureRegs',
    '            ext   AUnit_AppendMem',
    '            ext   AUnit_AppendMemAt',
    '            ext   AUnit_AppendValue',
    '            ext   AUnit_WriteResults',
    '            ext   AUnit_Fail',
    '            ext   AUnit_RecordCall',
    '            ext   _AU_MkRegs',
    '',
    'Main',
    '            clc',
    '            xce                      ; native mode',
    '            rep   #$30               ; 16-bit A and X/Y',
    '',
    '            phk',
    '            plb                      ; DBR = program bank ($02)',
    '',
    '            jsl   AUnit_Init',
    '',
  );

  _emitRegSetup(registers, '            ', emit, 'merlin32');

  memory.forEach((item, i) => {
    const offset = item.offset ?? 0;
    const data   = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data);
    if (data.length === 0) return;
    emit(
      `* --- memory setup ${i}: ${addrExpr(item.label, offset)} (${data.length} bytes) ---`,
      `            lda   #${data.length - 1}`,
      `            ldx   #_AUSetup${i}`,
      `            ldy   #${addrExpr(item.label, offset)}`,
      `            mvn   ^${item.label},^_AUSetup${i}`,
      '',
    );
  });

  emit('* --- call ---');
  if (registers.DBR !== undefined) emit('            plb');
  if (registers.P   !== undefined) emit('            plp');
  emit(
    `            ${callMode}   ${call}`,
    '',
    '* --- capture registers ---',
    '            php',
    '            phk',
    '            plb',
    '            rep   #$30',
    '            jsl   AUnit_CaptureRegs',
    '',
  );

  captureMemory.forEach((item, i) => {
    if (item.address !== undefined) {
      const bank  = (item.address >>> 16) & 0xFF;
      const lo    = item.address & 0xFFFF;
      const bankS = `$${bank.toString(16).padStart(2, '0').toUpperCase()}`;
      const loS   = `$${lo.toString(16).padStart(4, '0').toUpperCase()}`;
      emit(
        `* --- capture memory ${i}: ${bankS}/${loS.slice(1)} (${item.length} bytes) ---`,
        `            lda   #${loS}`,
        `            ldx   #${item.length}`,
        `            ldy   #${bankS}`,
        '            jsl   AUnit_AppendMemAt',
        '',
      );
    } else {
      const offset = item.offset ?? 0;
      emit(
        `* --- capture memory ${i}: ${addrExpr(item.label, offset)} (${item.length} bytes) ---`,
        `            lda   #${addrExpr(item.label, offset)}`,
        `            ldx   #${item.length}`,
        '            jsl   AUnit_AppendMem',
        '',
      );
    }
  });

  emit(
    '            jsl   AUnit_WriteResults',
    '            rtl',
    '',
  );

  // Inline data tables (after RTL — never executed)
  memory.forEach((item, i) => {
    const data = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data);
    if (data.length === 0) return;
    emit(..._hexLinesMerlin(`_AUSetup${i}`, data));
  });

  allocMemory.forEach(item => {
    if (item.data) {
      emit(..._hexLinesMerlin(`${item.label}   `, item.data));
    } else {
      emit(`${item.label}    ds    ${item.length}`);
    }
  });

  emit('');

  for (const p of beforePaths) emit(`            put   ${putPath(p)}`);
  for (const p of afterPaths)  emit(`            put   ${putPath(p)}`);

  const source  = lines.join('\n') + '\n';
  const genPath = join(tmpDir, genName + '.s');
  await writeFile(genPath, source, 'utf8');

  // sourceDir = tmpDir: Merlin32 resolves PUT paths relative to the primary
  // source file directory (genPath's dir = tmpDir), so cwd = tmpDir is correct.
  // _runTestMerlin32 generates the AUnit runtime as a second segment automatically.
  return await _runTestMerlin32(genPath, tmpDir, tmpDir, opts);
}

// ---------------------------------------------------------------------------
// Hex data emission helpers — split into 64-byte (128 hex char) chunks so
// Merlin32's line-length limit is not exceeded, and ORCA matches the layout.
// ---------------------------------------------------------------------------

// Returns an array of Merlin32 'hex' directive lines for the given data buffer.
// The first line carries `label`; continuation lines are indented to column 10.
function _hexLinesMerlin(label, data) {
  const hexStr = (Buffer.isBuffer(data) ? data : Buffer.from(data)).toString('hex').toUpperCase();
  const lines = [];
  for (let i = 0; i < hexStr.length || i === 0; i += 128) {
    const chunk = hexStr.slice(i, i + 128) || '';
    if (i === 0) lines.push(`${label} hex   ${chunk}`);
    else         lines.push(`          hex   ${chunk}`);
  }
  return lines;
}

// Returns an array of ORCA/M 'dc h''...' directive lines for the given data buffer.
function _hexLinesOrca(label, data) {
  const hexStr = (Buffer.isBuffer(data) ? data : Buffer.from(data)).toString('hex').toUpperCase();
  const lines = [];
  for (let i = 0; i < hexStr.length || i === 0; i += 128) {
    const chunk = hexStr.slice(i, i + 128) || '';
    if (i === 0) lines.push(`${label} dc    h'${chunk}'`);
    else         lines.push(`          dc    h'${chunk}'`);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Mock stub helpers
// ---------------------------------------------------------------------------

// Normalize a single mock config entry to a canonical shape.
// Accepts a plain number (shorthand for returns: { A: N }),
// or an object with optional keys: returns, record, callType.
function _normalizeMock(cfg) {
  if (typeof cfg === 'number') return { returns: { A: cfg }, record: false, callType: 'jsl' };
  const { returns = {}, record = false, callType = 'jsl' } = cfg;
  const normalizedReturns = typeof returns === 'number' ? { A: returns } : { ...returns };
  return { returns: normalizedReturns, record, callType };
}

// Generate an ORCA/M mock stub segment for one mock.
//
// The stub is a standalone 'start'/'end' segment that:
//   - Optionally captures the caller's incoming registers into _AU_MkRegs
//     and calls AUnit_RecordCall (when record: true).
//   - Returns specified register values; unspecified registers pass through.
//     For recording stubs, pass-through values are explicitly restored from
//     _AU_MkRegs because AUnit_RecordCall clobbers A and X.
//   - Returns via RTL (callType 'jsl', default) or RTS (callType 'jsr').
function _generateOrcaMockStub(label, cfg, mockIndex) {
  const { returns, record, callType } = cfg;
  const hex4 = (n) => `$${(n & 0xFFFF).toString(16).padStart(4, '0').toUpperCase()}`;
  const retInstr = callType === 'jsr' ? 'rts' : 'rtl';
  // SP adjustment: JSL pushes 3 bytes + our PHP pushes 1 = 4; JSR pushes 2 + PHP pushes 1 = 3.
  const spAdj = callType === 'jsr' ? 3 : 4;

  const lines = [];
  const emit = (...s) => lines.push(...s);

  if (record) {
    emit(
      `${label}   start`,
      '            php',
      '            rep   #$30',
      '            longa on',
      '            longi on',
      '            sta   _AU_MkRegs+0',
      '            stx   _AU_MkRegs+2',
      '            sty   _AU_MkRegs+4',
      '            lda   1,s',
      '            and   #$00FF',
      '            sta   _AU_MkRegs+6',
      '            phd',
      '            pla',
      '            sta   _AU_MkRegs+8',
      `            tsc`,
      '            clc',
      `            adc   #${spAdj}`,
      '            sta   _AU_MkRegs+10',
      '            sep   #$20',
      '            phb',
      '            pla',
      '            rep   #$20',
      '            and   #$00FF',
      '            sta   _AU_MkRegs+12',
      '            sep   #$20',
      '            phk',
      '            pla',
      '            rep   #$20',
      '            and   #$00FF',
      '            sta   _AU_MkRegs+14',
      `            lda   #${mockIndex}`,
      '            jsl   AUnit_RecordCall',
    );
    // Restore registers that are not overridden (AUnit_RecordCall clobbers A and X).
    if (returns.A === undefined) emit('            lda   _AU_MkRegs+0');
    if (returns.X === undefined) emit('            ldx   _AU_MkRegs+2');
    // Y is not clobbered by AUnit_RecordCall; no restore needed.
    emit('            plp');
  } else {
    emit(
      `${label}   start`,
      '            rep   #$30',
      '            longa on',
      '            longi on',
    );
  }

  if (returns.carry === true)  emit('            sec');
  if (returns.carry === false) emit('            clc');
  if (returns.A !== undefined) emit(`            lda   #${hex4(returns.A)}`);
  if (returns.X !== undefined) emit(`            ldx   #${hex4(returns.X)}`);
  if (returns.Y !== undefined) emit(`            ldy   #${hex4(returns.Y)}`);
  emit(`            ${retInstr}`, '            end');

  return lines.join('\n') + '\n';
}

// Generate a Merlin32 mock stub for one mock.
//
// Unlike ORCA/M, Merlin32 inline code shares the enclosing segment, so
// no start/end wrappers are needed and all library labels are accessible
// directly (no cross-segment entry export required).
function _generateMerlinMockStub(label, cfg, mockIndex) {
  const { returns, record, callType } = cfg;
  const hex4 = (n) => `$${(n & 0xFFFF).toString(16).padStart(4, '0').toUpperCase()}`;
  const retInstr = callType === 'jsr' ? 'rts' : 'rtl';
  const spAdj = callType === 'jsr' ? 3 : 4;

  const lines = [];
  const emit = (...s) => lines.push(...s);

  if (record) {
    // _AU_MkRegs is in the library bank; stubs run in the test bank.
    // STA supports absolute-long (>); STX/STY do not, so we push then pull into A.
    emit(
      `${label}`,
      '            php',
      '            rep   #$30',
      '            sta   >_AU_MkRegs+0',   // A
      '            phx',                    // X — no STX long mode
      '            pla',
      '            sta   >_AU_MkRegs+2',
      '            phy',                    // Y — no STY long mode
      '            pla',
      '            sta   >_AU_MkRegs+4',
      '            lda   1,s',              // P (PHX/PLA and PHY/PLA are stack-neutral)
      '            and   #$00FF',
      '            sta   >_AU_MkRegs+6',
      '            phd',
      '            pla',
      '            sta   >_AU_MkRegs+8',
      '            tsc',
      '            clc',
      `            adc   #${spAdj}`,
      '            sta   >_AU_MkRegs+10',
      '            sep   #$20',
      '            phb',
      '            pla',
      '            rep   #$20',
      '            and   #$00FF',
      '            sta   >_AU_MkRegs+12',
      '            sep   #$20',
      '            phk',
      '            pla',
      '            rep   #$20',
      '            and   #$00FF',
      '            sta   >_AU_MkRegs+14',
      `            lda   #${mockIndex}`,
      '            jsl   AUnit_RecordCall',
    );
    // Restore X first (via LDA+TAX, which clobbers A), then restore A.
    if (returns.X === undefined) {
      emit('            lda   >_AU_MkRegs+2');
      emit('            tax');
    }
    if (returns.A === undefined) emit('            lda   >_AU_MkRegs+0');
    emit('            plp');
  } else {
    emit(`${label}`, '            rep   #$30');
  }

  if (returns.carry === true)  emit('            sec');
  if (returns.carry === false) emit('            clc');
  if (returns.A !== undefined) emit(`            lda   #${hex4(returns.A)}`);
  if (returns.X !== undefined) emit(`            ldx   #${hex4(returns.X)}`);
  if (returns.Y !== undefined) emit(`            ldy   #${hex4(returns.Y)}`);
  emit(`            ${retInstr}`);

  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// captureMemory decoding helpers (used by cpu65816)
// ---------------------------------------------------------------------------

// Byte size for each supported 'as' type name.
const _AS_SIZE = {
  byte: 1, db: 1,
  word: 2, words: 2, dw: 2,
  long: 3, longs: 3, dl: 3,
  dd:   4,
  shr: 0x8000, // 32768-byte Super HiRes screen; decoded to PNG by cpu65816
};

// Decode `count` typed values from `buf` using the given `as` type name.
// Returns a single number when count === 1, an array otherwise.
function _decodeMemory(buf, as, count) {
  const size = _AS_SIZE[as];
  if (size === undefined) throw new Error(`cpu65816: unknown captureMemory type '${as}'`);
  const vals = [];
  for (let i = 0; i < count; i++) {
    const off = i * size;
    let v;
    if      (size === 1) v = buf[off];
    else if (size === 2) v = buf.readUInt16LE(off);
    else if (size === 3) v = buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16);
    else                 v = buf.readUInt32LE(off);
    vals.push(v);
  }
  return count === 1 ? vals[0] : vals;
}

// ---------------------------------------------------------------------------
// _runSequenceOrca — generate and run an ORCA/M sequence harness
// ---------------------------------------------------------------------------
async function _runSequenceOrca(config, genName, tmpDir, opts) {
  const { steps, captures, allocMemory, mockEntries, includes, inline } = config;

  const aunitS  = join(_runnerDir, 'lib', 'aunit.s');
  const ioS     = join(_runnerDir, 'lib', 'io.s');
  const copyPath = p => p.replace(/\\/g, '/');

  const mockInline = mockEntries.map(([mockLabel, cfg, idx]) => ({
    src: _generateOrcaMockStub(mockLabel, cfg, idx),
    placement: 'after',
  }));

  const { beforePaths, afterPaths } = await _resolveAllSources(
    includes, [...inline, ...mockInline], tmpDir, genName
  );

  const lines = [];
  const emit  = (...strs) => lines.push(...strs);

  emit(
    '* Auto-generated AUnit sequence harness — do not edit',
    '',
    '        org    $020000',
    'Main    start',
    '',
    '        clc',
    '        xce                    ; native mode',
    '        rep    #$30            ; 16-bit A and X/Y',
    '        longa  on',
    '        longi  on',
    '',
    '        phk',
    '        plb                    ; DBR = program bank ($02)',
    '',
    '        jsl    AUnit_Init',
    '',
  );

  let lastMx = 0;
  steps.forEach((step, i) => {
    const { type, label } = step;
    emit(`* --- step ${i}: ${type}${label ? ' ' + label : ''} ---`);
    lastMx = _emitSequenceStep(step, lastMx, '        ', emit, 'orca');
  });

  emit('* --- capture registers (end of sequence) ---');
  emit('        php');
  if (lastMx !== 0) {
    emit('        rep    #$30');
    emit('        longa  on');
    emit('        longi  on');
  }
  emit('        jsl    AUnit_CaptureRegs');
  emit('');

  const addrExpr = (label, offset = 0) => offset === 0 ? label : `${label}+${offset}`;

  captures.forEach((item, i) => {
    if (item.address !== undefined) {
      const bank  = (item.address >>> 16) & 0xFF;
      const lo    = item.address & 0xFFFF;
      const bankS = `$${bank.toString(16).padStart(2, '0').toUpperCase()}`;
      const loS   = `$${lo.toString(16).padStart(4, '0').toUpperCase()}`;
      emit(
        `* --- capture memory ${i}: ${bankS}/${loS.slice(1)} (${item.length} bytes) ---`,
        `        lda    #${loS}`,
        `        ldx    #${item.length}`,
        `        ldy    #${bankS}`,
        '        jsl    AUnit_AppendMemAt',
        '',
      );
    } else {
      const offset = item.offset ?? 0;
      emit(
        `* --- capture memory ${i}: ${addrExpr(item.label, offset)} (${item.length} bytes) ---`,
        `        lda    #${addrExpr(item.label, offset)}`,
        `        ldx    #${item.length}`,
        '        jsl    AUnit_AppendMem',
        '',
      );
    }
  });

  allocMemory.forEach((item, i) => {
    const captureIdx = captures.length + i;
    emit(
      `* --- capture alloc ${captureIdx}: ${item.label} (${item.length} bytes) ---`,
      `        lda    #${item.label}`,
      `        ldx    #${item.length}`,
      '        jsl    AUnit_AppendMem',
      '',
    );
  });

  emit(
    '        jsl    AUnit_WriteResults',
    '        rtl',
    '',
  );

  allocMemory.forEach(item => {
    if (item.data) {
      emit(..._hexLinesOrca(`${item.label}   `, item.data));
    } else {
      emit(`${item.label}    ds    ${item.length}`);
    }
  });

  emit(
    '',
    '        end',
    '',
  );

  for (const p of beforePaths) emit(`        copy   ${copyPath(p)}`);
  for (const p of afterPaths)  emit(`        copy   ${copyPath(p)}`);
  emit(
    `        copy   ${copyPath(aunitS)}`,
    `        copy   ${copyPath(ioS)}`,
  );

  const source  = lines.join('\n') + '\n';
  const genPath = join(tmpDir, genName + '.s');
  await writeFile(genPath, source, 'utf8');

  return await _runTest(genPath, tmpDir, tmpDir, opts);
}

// ---------------------------------------------------------------------------
// _runSequenceMerlin32 — generate and run a Merlin32 sequence harness
// ---------------------------------------------------------------------------
async function _runSequenceMerlin32(config, genName, tmpDir, opts) {
  const { steps, captures, allocMemory, mockEntries, includes, inline } = config;
  const putPath = absPath => relative(tmpDir, absPath).replace(/\\/g, '/');

  const mockInline = mockEntries.map(([mockLabel, cfg, idx]) => ({
    src: _generateMerlinMockStub(mockLabel, cfg, idx),
    placement: 'after',
  }));

  const { beforePaths, afterPaths } = await _resolveAllSources(
    includes, [...inline, ...mockInline], tmpDir, genName
  );

  const lines = [];
  const emit  = (...strs) => lines.push(...strs);

  emit(
    '* Auto-generated AUnit sequence harness — do not edit',
    '',
    '            rel                      ; relocatable OMF segment',
    '            mx    %00                ; 16-bit A and X/Y',
    '',
    '* External references — AUnit runtime lives in its own segment below.',
    '            ext   AUnit_Init',
    '            ext   AUnit_CaptureRegs',
    '            ext   AUnit_AppendMem',
    '            ext   AUnit_AppendMemAt',
    '            ext   AUnit_AppendValue',
    '            ext   AUnit_WriteResults',
    '            ext   AUnit_Fail',
    '            ext   AUnit_RecordCall',
    '            ext   _AU_MkRegs',
    '',
    'Main',
    '            clc',
    '            xce                      ; native mode',
    '            rep   #$30               ; 16-bit A and X/Y',
    '',
    '            phk',
    '            plb                      ; DBR = program bank ($02)',
    '',
    '            jsl   AUnit_Init',
    '',
  );

  let lastMx = 0;
  steps.forEach((step, i) => {
    const { type, label } = step;
    emit(`* --- step ${i}: ${type}${label ? ' ' + label : ''} ---`);
    lastMx = _emitSequenceStep(step, lastMx, '            ', emit, 'merlin32');
  });

  emit('* --- capture registers (end of sequence) ---');
  emit('            php');
  if (lastMx !== 0) {
    emit('            rep   #$30');
    emit('            mx    %00');
  }
  emit('            jsl   AUnit_CaptureRegs');
  emit('');

  const addrExpr = (label, offset = 0) => offset === 0 ? label : `${label}+${offset}`;

  captures.forEach((item, i) => {
    if (item.address !== undefined) {
      const bank  = (item.address >>> 16) & 0xFF;
      const lo    = item.address & 0xFFFF;
      const bankS = `$${bank.toString(16).padStart(2, '0').toUpperCase()}`;
      const loS   = `$${lo.toString(16).padStart(4, '0').toUpperCase()}`;
      emit(
        `* --- capture memory ${i}: ${bankS}/${loS.slice(1)} (${item.length} bytes) ---`,
        `            lda   #${loS}`,
        `            ldx   #${item.length}`,
        `            ldy   #${bankS}`,
        '            jsl   AUnit_AppendMemAt',
        '',
      );
    } else {
      const offset = item.offset ?? 0;
      emit(
        `* --- capture memory ${i}: ${addrExpr(item.label, offset)} (${item.length} bytes) ---`,
        `            lda   #${addrExpr(item.label, offset)}`,
        `            ldx   #${item.length}`,
        '            jsl   AUnit_AppendMem',
        '',
      );
    }
  });

  allocMemory.forEach((item, i) => {
    const captureIdx = captures.length + i;
    emit(
      `* --- capture alloc ${captureIdx}: ${item.label} (${item.length} bytes) ---`,
      `            lda   #${item.label}`,
      `            ldx   #${item.length}`,
      '            jsl   AUnit_AppendMem',
      '',
    );
  });

  emit(
    '            jsl   AUnit_WriteResults',
    '            rtl',
    '',
  );

  allocMemory.forEach(item => {
    if (item.data) {
      emit(..._hexLinesMerlin(`${item.label}   `, item.data));
    } else {
      emit(`${item.label}    ds    ${item.length}`);
    }
  });

  emit('');

  for (const p of beforePaths) emit(`            put   ${putPath(p)}`);
  for (const p of afterPaths)  emit(`            put   ${putPath(p)}`);

  const source  = lines.join('\n') + '\n';
  const genPath = join(tmpDir, genName + '.s');
  await writeFile(genPath, source, 'utf8');

  // _runTestMerlin32 generates the AUnit runtime as a second segment automatically.
  return await _runTestMerlin32(genPath, tmpDir, tmpDir, opts);
}

// ---------------------------------------------------------------------------
// SequenceBuilder — accumulates steps and executes them as one harness
// ---------------------------------------------------------------------------
class SequenceBuilder {
  constructor(runFn) {
    this._run      = runFn;
    this._steps    = [];
    this._captures = [];
  }

  jsl(label, cfg = {}) { this._steps.push({ type: 'jsl', label, cfg }); return this; }
  jsr(label, cfg = {}) { this._steps.push({ type: 'jsr', label, cfg }); return this; }

  // src: string of assembly code to emit verbatim between surrounding steps.
  // opts.mx: declares the mx state the snippet exits in (default: unchanged).
  inline(src, opts = {}) { this._steps.push({ type: 'inline', src, opts }); return this; }

  captureMemory(spec) { this._captures.push(spec); return this; }

  // fn receives this builder and may call any builder methods on it.
  // Returns this for chaining: seq.step(_ => helper(_, args))
  step(fn) { fn(this); return this; }

  run() { return this._run(this._steps, this._captures); }
}

// ---------------------------------------------------------------------------
// cpu65816 — builder pattern for generated tests
// ---------------------------------------------------------------------------

/**
 * Create a bound test runner that captures shared config once and returns
 * `jsl` and `jsr` caller functions for use in vitest/jest describe blocks.
 *
 * @param {object} sharedConfig
 * @param {string[]} [sharedConfig.includes] Absolute paths to source files containing the functions under test.
 * @param {string}   [sharedConfig.assembler='orca']  'orca' or 'merlin32'.
 * @param {boolean}  [sharedConfig.keepArtifacts=false]
 * @param {boolean}  [sharedConfig.trace=false]
 * @returns {{ jsl: Function, jsr: Function }}
 *
 * @example
 *   const { jsl } = cpu65816({ includes: [SRC] });
 *   const r = await jsl('MyFunc', { A: 0x10 });
 *   expect(r.A).toBe(0x20);
 */
export function cpu65816(sharedConfig) {
  const {
    includes      = [],
    inline        = [],
    assembler     = 'orca',
    keepArtifacts = false,
    trace         = false,
    mocks:        sharedMocks = {},
    allocMemory:  sharedAlloc = [],
  } = sharedConfig;

  async function _call(callMode, label, callConfig = {}) {
    const {
      A, X, Y, DP, DBR, SP, P,
      memory        = [],
      captureMemory = [],
      allocMemory   = [],
      inline:       perCallInline = [],
      mocks:        perCallMocks  = {},
      ...perCallOpts
    } = callConfig;

    // Merge mocks: per-call entries override shared entries by name.
    const effectiveMocks = { ...sharedMocks, ...perCallMocks };
    const mockEntries = Object.entries(effectiveMocks).map(([name, raw], idx) =>
      [name, _normalizeMock(raw), idx]
    );
    const mockNames = mockEntries.map(([name]) => name);

    // Generate one inline stub per mock, placed after user includes so they
    // never shadow real definitions that a user include might provide.
    const mockInline = mockEntries.map(([mockLabel, cfg, idx]) => ({
      src: assembler === 'merlin32'
        ? _generateMerlinMockStub(mockLabel, cfg, idx)
        : _generateOrcaMockStub(mockLabel, cfg, idx),
      placement: 'after',
    }));

    // Normalize captureMemory: when 'as' is present, derive 'length' from
    // the element size and count so the harness generator always sees a length.
    // 'shr' maps to a fixed 32KB address-based capture decoded as PNG.
    // Each spec has either 'label' (assembly symbol) OR 'address' (24-bit), not both.
    const normalizedCapture = captureMemory.map(spec => {
      if (spec.as === 'shr') {
        return { address: spec.address ?? SHR_ADDR, length: 0x8000 };
      }
      if (spec.as === undefined) return spec;
      const size = _AS_SIZE[spec.as];
      if (size === undefined) throw new Error(`cpu65816: unknown captureMemory type '${spec.as}'`);
      const count = spec.count ?? 1;
      if (spec.address !== undefined) return { address: spec.address, length: size * count };
      return { label: spec.label, offset: spec.offset, length: size * count };
    });

    // Normalize allocMemory: same shape as captureMemory.
    // With 'as': length is derived from the type size × count; result is typed numbers.
    // Without 'as': 'length' must be given directly; result is a raw Buffer (supports .toString()).
    // Per-call entries override shared entries when labels match.
    const mergedAlloc = [...new Map([...sharedAlloc, ...allocMemory].map(s => [s.label, s])).values()];
    const normalizedAlloc = mergedAlloc.map(spec => {
      if (spec.data !== undefined) {
        const data = Buffer.isBuffer(spec.data) ? spec.data : Buffer.from(spec.data);
        if (spec.as !== undefined) {
          const size = _AS_SIZE[spec.as];
          if (size === undefined) throw new Error(`cpu65816: unknown allocMemory type '${spec.as}'`);
        }
        return { ...spec, data, length: data.length };
      }
      if (spec.as !== undefined) {
        const size = _AS_SIZE[spec.as];
        if (size === undefined) throw new Error(`cpu65816: unknown allocMemory type '${spec.as}'`);
        const count = spec.count ?? 1;
        return { ...spec, length: size * count };
      }
      if (spec.length === undefined) throw new Error(`cpu65816: allocMemory entry '${spec.label}' must specify either 'as' or 'length'`);
      return { ...spec };
    });

    // allocMemory entries are automatically captured after the call so their
    // values are available in result.memory, keyed by label.
    const totalCapture = [...normalizedCapture, ...normalizedAlloc];

    const result = await runGeneratedTest(
      { assembler, includes, inline: [...inline, ...perCallInline, ...mockInline], call: label, callMode,
        registers: { A, X, Y, DP, DBR, SP, P }, memory,
        captureMemory: totalCapture, allocMemory: normalizedAlloc },
      { keepArtifacts, trace, ...perCallOpts }
    );

    if (!result.ok) {
      throw new AssemblyError(
        `AUnit harness failed (status ${result.status}) calling ${label}`
      );
    }

    // Build memory output.  Combine captureMemory and allocMemory (in that
    // order) to match the order passed to runGeneratedTest.  Each spec is
    // keyed by label (assembly symbol) or, when only address is given, by
    // the 24-bit address as a lowercase hex string (e.g. 'e12000').
    // captureMemory entries come first; if one shares a label with an
    // allocMemory entry the captureMemory interpretation (as/count) wins.
    const allCaptureSpecs = [...captureMemory, ...mergedAlloc];
    const memOut    = {};
    const labelsOut = {};
    const imgOut    = {};
    const shrJobs   = [];

    allCaptureSpecs.forEach((spec, i) => {
      const entry = result.memory[i];
      if (!entry) return;
      const addr = spec.as === 'shr' ? (spec.address ?? SHR_ADDR) : spec.address;
      const key  = spec.label !== undefined ? spec.label : addr.toString(16);
      if (spec.label !== undefined && !Object.hasOwn(labelsOut, spec.label)) {
        labelsOut[spec.label] = entry.address;
      }
      if (Object.hasOwn(memOut, key)) return;
      if (spec.as === 'shr') {
        memOut[key] = entry.data;
        if (spec.png) {
          shrJobs.push({ key, data: entry.data, dest: typeof spec.png === 'string' ? spec.png : null });
        }
      } else if (spec.as !== undefined) {
        memOut[key] = _decodeMemory(entry.data, spec.as, spec.count ?? 1);
      } else {
        memOut[key] = entry.data;
      }
    });

    if (shrJobs.length > 0) {
      const { shrBufToPng } = await import('./shr2png.mjs');
      const { writeFile } = await import('node:fs/promises');
      for (const { key, data, dest } of shrJobs) {
        const png = await shrBufToPng(data);
        if (dest) await writeFile(dest, png);
        imgOut[key] = png;
      }
    }

    // Build r.mocks: group 'C' call records by mock name (only for record: true mocks).
    const mocksOut = {};
    for (const [name, cfg] of mockEntries) {
      if (cfg.record) mocksOut[name] = [];
    }
    for (const callRecord of result.calls) {
      const name = mockNames[callRecord.mockId];
      if (name !== undefined && Object.hasOwn(mocksOut, name)) {
        mocksOut[name].push({ ...callRecord.registers });
      }
    }

    const ret = {
      ...result.registers,
      memory: memOut,
      labels: labelsOut,
      images: imgOut,
      values: result.values,
      mocks:  mocksOut,
      raw:    result.raw,
    };

    return ret;
  }

  // -------------------------------------------------------------------------
  // sequence — accumulate multiple calls into a single generated harness
  //
  // seqConfig (all optional):
  //   includes    — additional source files for this sequence (appended after
  //                 the shared cpu65816 includes).
  //   mocks       — mock overrides merged on top of the shared cpu65816 mocks
  //                 for the entire sequence (same static-stub semantics; no
  //                 per-step overrides are possible within a single harness).
  //   allocMemory — labeled storage declarations (ds N) placed in the data
  //                 section after RTL; auto-captured into r.memory by label.
  // -------------------------------------------------------------------------
  function sequence(seqConfig = {}) {
    const {
      includes:    seqIncludes = [],
      mocks:       seqMocks    = {},
      allocMemory: rawAlloc    = [],
    } = seqConfig;

    const effectiveMocks = { ...sharedMocks, ...seqMocks };
    const mockEntries = Object.entries(effectiveMocks).map(([name, raw], idx) =>
      [name, _normalizeMock(raw), idx]
    );
    const mockNames = mockEntries.map(([name]) => name);

    const allIncludes = [...includes, ...seqIncludes];

    async function _runSequence(steps, rawCaptures) {
      // Normalize captureMemory specs (same rules as cpu65816._call).
      const normalizedCaptures = rawCaptures.map(spec => {
        if (spec.as === 'shr') return { address: spec.address ?? SHR_ADDR, length: 0x8000 };
        if (spec.as === undefined) return spec;
        const size = _AS_SIZE[spec.as];
        if (size === undefined) throw new Error(`sequence: unknown captureMemory type '${spec.as}'`);
        const count = spec.count ?? 1;
        if (spec.address !== undefined) return { address: spec.address, length: size * count };
        return { label: spec.label, offset: spec.offset, length: size * count };
      });

      // Normalize allocMemory specs.
      // Per-sequence entries override shared entries when labels match.
      const mergedAlloc = [...new Map([...sharedAlloc, ...rawAlloc].map(s => [s.label, s])).values()];
      const normalizedAlloc = mergedAlloc.map(spec => {
        if (spec.data !== undefined) {
          const data = Buffer.isBuffer(spec.data) ? spec.data : Buffer.from(spec.data);
          if (spec.as !== undefined) {
            const size = _AS_SIZE[spec.as];
            if (size === undefined) throw new Error(`sequence: unknown allocMemory type '${spec.as}'`);
          }
          return { ...spec, data, length: data.length };
        }
        if (spec.as !== undefined) {
          const size = _AS_SIZE[spec.as];
          if (size === undefined) throw new Error(`sequence: unknown allocMemory type '${spec.as}'`);
          return { ...spec, length: (spec.count ?? 1) * size };
        }
        if (spec.length === undefined)
          throw new Error(`sequence: allocMemory entry '${spec.label}' must specify 'as' or 'length'`);
        return { ...spec };
      });

      const suffix  = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const genName = `_aunit_seq_${suffix}`;
      const tmpDir  = await mkdtemp(join(tmpdir(), 'au'));

      try {
        const runConfig = {
          steps,
          captures: normalizedCaptures,
          allocMemory: normalizedAlloc,
          mockEntries,
          includes: allIncludes,
          inline,
        };

        const result = assembler === 'merlin32'
          ? await _runSequenceMerlin32(runConfig, genName, tmpDir, { keepArtifacts, trace })
          : await _runSequenceOrca(runConfig, genName, tmpDir, { keepArtifacts, trace });

        if (!result.ok)
          throw new AssemblyError(`AUnit sequence harness failed (status ${result.status})`);

        // Decode memory output — captureMemory specs first, then allocMemory.
        // If a captureMemory entry shares a label with an allocMemory entry,
        // the captureMemory interpretation (as/count) wins.
        const allCaptureSpecs = [...rawCaptures, ...mergedAlloc];
        const memOut = {}, labelsOut = {}, imgOut = {}, shrJobs = [];

        allCaptureSpecs.forEach((spec, i) => {
          const entry = result.memory[i];
          if (!entry) return;
          const addr = spec.as === 'shr' ? (spec.address ?? SHR_ADDR) : spec.address;
          const key  = spec.label !== undefined ? spec.label : addr.toString(16);
          if (spec.label !== undefined && !Object.hasOwn(labelsOut, spec.label)) {
            labelsOut[spec.label] = entry.address;
          }
          if (Object.hasOwn(memOut, key)) return;
          if (spec.as === 'shr') {
            memOut[key] = entry.data;
            if (spec.png) shrJobs.push({ key, data: entry.data, dest: typeof spec.png === 'string' ? spec.png : null });
          } else if (spec.as !== undefined) {
            memOut[key] = _decodeMemory(entry.data, spec.as, spec.count ?? 1);
          } else {
            memOut[key] = entry.data;
          }
        });

        if (shrJobs.length > 0) {
          const { shrBufToPng } = await import('./shr2png.mjs');
          const { writeFile: _wf } = await import('node:fs/promises');
          for (const { key, data, dest } of shrJobs) {
            const png = await shrBufToPng(data);
            if (dest) await _wf(dest, png);
            imgOut[key] = png;
          }
        }

        // Build r.mocks from 'C' call records.
        const mocksOut = {};
        for (const [name, cfg] of mockEntries) {
          if (cfg.record) mocksOut[name] = [];
        }
        for (const callRecord of result.calls) {
          const name = mockNames[callRecord.mockId];
          if (name !== undefined && Object.hasOwn(mocksOut, name)) {
            mocksOut[name].push({ ...callRecord.registers });
          }
        }

        return {
          ...result.registers,
          memory: memOut,
          labels: labelsOut,
          images: imgOut,
          values: result.values,
          mocks:  mocksOut,
          raw:    result.raw,
        };
      } finally {
        if (keepArtifacts) {
          console.log(`[aunit] sequence artifacts kept in: ${tmpDir}`);
        } else {
          await _rmRetry(tmpDir);
        }
      }
    }

    return new SequenceBuilder(_runSequence);
  }

  return {
    jsl:      (label, cfg) => _call('jsl', label, cfg),
    jsr:      (label, cfg) => _call('jsr', label, cfg),
    sequence,
  };
}

// ---------------------------------------------------------------------------
// Shared error class
// ---------------------------------------------------------------------------

export class AssemblyError extends Error {
  constructor(msg) { super(msg); this.name = 'AssemblyError'; }
}
