# ADR-006: Sequence Builder for Multi-Step Harnesses

**Date:** 2026-06-06  
**Status:** Accepted

## Context

`cpu65816` makes single-function tests ergonomic: one `jsl(label, config)` call generates a complete harness, assembles it, runs it, and returns a flat result object. But a meaningful slice of real tests cannot be expressed as a single function call.

Consider verifying a PPU register bank: the test must call `PPUCTRL_WRITE` to set the control register, then call `PPUADDR_WRITE` twice to latch an address, then call `PPUDATA_WRITE` several times to fill memory, then call `PPUDATA_READ` several times to read it back. Each call feeds the next. The functions share stateful hardware registers that live in a fixed memory location, not in the CPU registers returned by the harness.

Before this change, the only way to test such a sequence was a hand-written `.s` harness passed to `runGeneratedTest({ harnessFile })`. That works but gives up everything `cpu65816` provides:

- The test author must write correct `AUnit_Init` / `AUnit_CaptureRegs` / `AUnit_WriteResults` boilerplate.
- Register setup, memory pre-population, and memory capture are expressed as assembly rather than as a JS config object.
- Mocks cannot be declared from JS — stubs must be inlined in the `.s` file.
- Every change to the sequence means editing both the `.s` file and the `.test.mjs` file.

A secondary trigger: the `inline` feature (ADR-004) showed that test-specific assembly can be expressed as JS strings without a dedicated file. Sequences are a natural extension: if small snippets can be inline, a complete ordered call sequence can be too.

## Decision

Add a `sequence(seqConfig?)` method to the object returned by `cpu65816()`. It returns a `SequenceBuilder` that accumulates steps and, on `.run()`, generates a single harness covering the whole sequence.

```javascript
const { jsl, jsr, sequence } = cpu65816({
  includes:  [PPU_REGS_S],
  assembler: 'merlin32',
});

const r = await sequence({ allocMemory: [{ label: 'readBuf', length: 5 }] })
  .jsl('PPUCTRL_WRITE',  { A: 0x00, mx: 3 })
  .jsl('PPUADDR_WRITE',  { A: 0x20 })
  .jsl('PPUADDR_WRITE',  { A: 0x00 })
  .jsl('PPUDATA_WRITE',  { A: 0x01 })
  .jsl('PPUDATA_WRITE',  { A: 0x02 })
  .jsl('PPUDATA_READ')
  .inline('            sta   readBuf+0')
  .jsl('PPUDATA_READ')
  .inline('            sta   readBuf+1')
  .captureMemory({ label: 'PPU_MEM', offset: 0x2000, count: 4, as: 'byte' })
  .run();

expect(r.memory.readBuf.readUInt8(0)).toBe(1);
expect(r.memory.PPU_MEM).toEqual([1, 2, 0, 0]);
```

The result shape is identical to single-call `cpu65816`: `r.A`, `r.X`, `r.memory`, `r.mocks`, `r.values`, `r.raw`. There is no separate "sequence result" type to learn.

## Design goals and their implementations

### Goal 1 — one harness, one assembler run

The sequence produces a single `.s` file in a temp directory, assembled and run exactly once. There is no coordination between multiple harness runs; all functions share the same address space and the same GoldenGate process lifetime, which is what makes inter-call state (hardware registers, shared memory) work correctly.

The generated harness structure is:

```
AUnit_Init

  ; step 0
  [register setup in rep #$30]
  [mx transition if mx specified]
  jsl PPUCTRL_WRITE

  ; step 1 ...

  ; step N: inline
  sta  readBuf+0

  ; end of sequence
  php
  rep  #$30
  jsl  AUnit_CaptureRegs

  [captureMemory calls]
  [allocMemory capture calls]

  jsl  AUnit_WriteResults
  rtl

  ; data area (after RTL — never executed)
readBuf   ds  5
```

The `php` must be the very first instruction after the last step, exactly as in single-call mode, so that `AUnit_CaptureRegs` reads the correct P byte from the stack.

### Goal 2 — register state flows between steps without repeating it

Each `.jsl()`/`.jsr()` step specifies only the registers it needs to change. Unspecified registers are left at whatever value the preceding step returned. This matches what a programmer would write by hand: set A for the first call, let subsequent calls inherit the return value.

Register initialisation for a step (when any register is specified) always runs in 16-bit mode regardless of the current `mx` state, then the mx transition is applied after the loads. This keeps the generated immediate sizes predictable and reuses `_emitRegSetup` unchanged. The generated sequence for `{ A: 0x20, mx: 3 }` arriving after a `mx=3` step:

```asm
rep   #$30       ; widen to load 16-bit immediate safely
mx    %00        ; (Merlin32) assembler tracking
lda   #$0020
sep   #$30       ; restore 8-bit mode before the call
mx    %11
jsl   PPUADDR_WRITE
```

If no registers are specified, no transition is emitted unless `mx` itself changes.

### Goal 3 — mx mode control without manual sep/rep

GS/OS toolbox calls and many NES/PPU emulation layers use 8-bit accumulator mode throughout. Requiring the test author to emit `sep #$30` between every step would be noisy and error-prone.

The `mx` option on a step declares the processor mode that must be active when the call executes. Values 0–3 map directly to Merlin32's `mx %NN` bit field: bit 1 = M (0 = 16-bit A), bit 0 = X (0 = 16-bit X/Y). The builder tracks `lastMx` across steps and emits only the delta (`sep`/`rep` for the bits that change). When `mx` is not specified on a step, the mode flows through from the previous step.

At sequence end, the capture epilogue always emits `rep #$30` before `AUnit_CaptureRegs` if needed, because the library routines require 16-bit A.

`mx` on an `.inline()` step declares the mode the snippet exits in, so the builder can compute the correct transition before the next `.jsl()`/`.jsr()` without parsing the assembly text.

### Goal 4 — inline assembly for inter-step manipulation

`.inline(src, opts?)` emits a string (or newline-separated string) verbatim into the execution stream between surrounding call steps. This covers cases that are too simple for a separate include file but cannot be expressed as register loads: saving a return value to a named label, masking bits, toggling a flag. The alternative — a helper assembly function wrapping a single instruction — would require a separate file and an extra JSL.

Inline snippets are positional: they run at the exact point they appear in the chain, in order with the surrounding `.jsl()`/`.jsr()` steps.

### Goal 5 — storage allocation without a stub file

Single-call `cpu65816` has `allocMemory`: labeled `ds N` declarations placed in the data area after `RTL`, auto-captured into `r.memory`. Sequences carry the same option at the `sequence()` level. This lets the test author declare scratch labels used by `.inline()` steps without providing a separate stub file:

```javascript
sequence({ allocMemory: [{ label: 'result', as: 'word' }] })
  .jsl('Compute')
  .inline('            sta   result')
  .run();
// r.memory.result === computed value
```

The `allocMemory` labels appear in `r.memory` keyed by label, exactly as in single-call mode.

### Goal 6 — mocks work identically to single-call mode

The existing mock mechanism (ADR-005) injects stubs as `inline` source with `placement: 'after'`. Sequences use exactly the same path: shared `cpu65816` mocks and any sequence-level `mocks` (passed to `sequence({ mocks: {...} })`) are merged and injected as after-placed inline stubs before assembly. Recording stubs (`record: true`) append `'C'` records to the AUNT packet; `r.mocks[label]` holds the array of call snapshots for the whole sequence, in call order across all steps.

Per-step mock overrides are intentionally not supported. A mock stub is a single piece of statically generated assembly; there is no mechanism for it to return different values on different invocations within the same harness. The constraint is the same as in single-call mode (see ADR-005) — it is simply more visible in a sequence because multiple calls to the same mocked function are common.

### Goal 7 — identical result shape to single-call

`r.A`, `r.X`, `r.Y`, etc. reflect the register state after the last step (the `AUnit_CaptureRegs` capture at sequence end). `r.memory` holds both `.captureMemory()` specs and `allocMemory` auto-captures, keyed by label. `r.mocks`, `r.values`, `r.raw` have the same semantics as in single-call mode.

There is no `r.steps[N]` per-step register history in the current implementation. Inter-step register values can be recovered by storing them via `.inline()` into an `allocMemory` label.

## Alternatives considered

**Multiple `jsl()` calls sharing a harness via a different API.** An alternative was to add a `batch` concept where multiple `jsl()` calls issued inside a callback share a single harness. This was rejected because it would require either an unusual callback-based API (`cpu65816.batch(fn)`) or a complex deferred-execution model, and would make the call order implicit rather than explicit in the chain.

**Per-step mx via a `mode: '8bit' | '16bit'` option.** An earlier proposal used a `mode` string. Replaced by the numeric `mx` (0–3) option which maps directly to the two processor status bits, matching Merlin32's own `mx %NN` directive syntax and making mixed M/X configurations (e.g., 8-bit A with 16-bit X) expressible.

**A `stubs` option on `sequence()` for extra include files.** The initial proposal used `stubs: [FILE]` for extra include files needed by the sequence (allocation tables, dispatch stubs). Renamed to `includes` to match the `cpu65816` shared config vocabulary. The `allocMemory` option covers the most common allocation use case without a separate file.

## Consequences

- Tests that required a hand-written `.s` harness solely to chain two or three function calls can now be expressed entirely in JS.
- The sequence result is always the state after the final step; there is no way to assert on intermediate register values without using `.inline()` to save them.
- Per-step mock overrides remain impossible. A sequence that needs `ExtFunc` to return different values on different calls must use a hand-written `.inline()` stub with explicit dispatch logic.
- `sequence()` is additive: `runGeneratedTest`, single-call `jsl`/`jsr`, and hand-written harnesses remain available and are the right tool when the sequence builder's constraints do not fit.
