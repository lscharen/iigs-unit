# ADR-005: Mock Stub Design for Assembly Unit Tests

**Date:** 2026-06-06  
**Status:** Accepted

## Context

When testing a 65816 assembly function in isolation, any external subroutines it calls (`JSL`/`JSR`) must be resolved at link time. Without test infrastructure, the real implementations are included, which may:

- Depend on hardware state (toolbox calls, GS/OS)
- Have their own complex setup requirements
- Produce results that make the test non-deterministic
- Be unavailable (functions from another module not yet written)

Mocking in higher-level languages is well-understood. This ADR documents what we implemented for assembly unit tests, why we made the choices we did, and what consciously is *not* supported.

## Decision

iigs-unit generates assembly stub segments from a `mocks` JS object passed to `cpu65816`. Each stub replaces a named external symbol, optionally returns fixed register values, optionally records the incoming register state of every invocation, and returns via `RTL` (or `RTS` for `JSR`-called functions).

The full mock config for one function is:

```javascript
{
  returns:  { A?, X?, Y?, carry? },  // values to load before returning
  record:   boolean,                 // capture incoming registers per call
  callType: 'jsl' | 'jsr',          // must match the call instruction used
}
```

A plain number `N` is shorthand for `{ returns: { A: N } }`.

### How stubs are wired in

Stubs are injected as `inline` source with `placement: 'after'`. This guarantees they are included *after* user `includes` files, so a stub cannot shadow a real function definition that a user file provides. The linker resolves the external symbol to the stub rather than to any actual implementation, because no real implementation is present.

### How recording works

When `record: true`, the stub:

1. Saves A, X, Y, P, DP, SP, DBR, K to a scratch buffer (`_AU_MkRegs`) before touching any registers.
2. Computes the pre-call SP by adjusting for the stack bytes pushed by the stub's own `PHP` and the return address pushed by `JSL`/`JSR`.
3. Calls `AUnit_RecordCall` (a new library routine) with the mock's 0-based index in A.
4. Restores A and X if they are not overridden in `returns` (because `AUnit_RecordCall` clobbers those registers).
5. Loads any overridden return values and returns.

`AUnit_RecordCall` appends a `'C'` record to the AUNT packet containing the mock index and the 8 saved register words. The JS parser collects all `'C'` records and groups them by mock index into `r.mocks[label]`, producing an array of register snapshots in call order.

### Stub placement in the include order

```
[ 'before' includes and inline — user files, real definitions ]
[ 'after'  includes and inline — mock stubs land here        ]
  aunit.s / aunit.merlin.s
  io.s    / io.merlin.s
```

This ordering means a mock can call `AUnit_RecordCall` without any forward-reference issues: the library segment follows the stubs.

## What is supported

| Capability | Supported |
|---|---|
| Replace external symbol with a stub | Yes |
| Return fixed A, X, Y register values | Yes |
| Return with carry set or cleared | Yes |
| Record incoming register state per call | Yes |
| Multiple simultaneous mocks | Yes |
| Per-call mock override | Yes |
| Shorthand number syntax | Yes |
| Both ORCA/M and Merlin32 assemblers | Yes |

## What is NOT supported, and why

This section is important for users coming from Jest, JUnit, Mockito, Python `unittest.mock`, or similar.

### No per-invocation different return values

Higher-level mocks can return different values on successive calls:

```python
mock.side_effect = [42, 99, raise_error]
```

iigs-unit stubs return the same fixed value on every invocation. The reason is straightforward: variable return sequences would require a call counter and a small lookup table to be emitted into the stub, both of which must live in assembly and be sized at code-generation time. The added complexity was not justified for the current use cases, which typically call the same external function with the same expected result.

**Workaround**: write the per-invocation logic in a hand-written inline snippet and pass it via `inline`.

### No argument matchers or call count assertions

Mocking libraries offer APIs like:

```java
verify(mock).calledWith(argThat(x -> x > 0)).times(2);
```

iigs-unit records register snapshots but makes no assertions about them. Assertions are the test author's responsibility in the JS `expect` layer. The reason: the 65816 has no structured argument passing convention — registers, the stack, and direct-page memory all carry arguments depending on the calling convention. Encoding a generic argument matcher in generated assembly is not feasible.

**What you get instead**: `r.mocks.MyFunc[0].A` gives you the raw register value. Assert on it with `expect(r.mocks.MyFunc[0].A).toBe(...)`.

### No spy / wrapper pattern

Some mocking systems let a mock also call through to the real implementation:

```javascript
jest.spyOn(obj, 'method').mockImplementation((...args) => {
  const result = original(...args);
  captureCall(args, result);
  return result;
});
```

iigs-unit stubs completely replace the external symbol. There is no way to forward to a real implementation from within the stub because the linker resolves all references; if the stub exists, the real function is never linked.

**Workaround**: don't mock the function — include the real source file and use `captureMemory` / `allocMemory` to observe side effects.

### No mock verification at teardown

Jest, Mockito, and friends automatically fail a test if an expected mock was not called. iigs-unit does nothing at teardown; the `r.mocks` array is simply empty if the stub was never entered. If you want to assert that a function was called exactly once, write `expect(r.mocks.ExtFunc).toHaveLength(1)` explicitly.

### No memory-writing side effects

A stub cannot write to memory as part of its return. If the real function writes a result into a pointer argument, the stub has no way to replicate that without custom assembly.

**Workaround**: use an `inline` snippet that does the write manually, or provide fixture data via the `memory` config key.

### No stack inspection

Captured register snapshots include SP but not a stack dump. Arguments passed on the stack are not decoded by iigs-unit.

### Recording only covers registers at stub entry

The `record: true` feature captures registers as they were when `JSL`/`JSR` transferred control to the stub. It does not capture registers as they were at the `JSL`/`JSR` instruction itself (those are identical on 65816 — the call instruction does not modify A, X, or Y). It also does not capture any state *between* the call instruction and the stub's first instruction; there is none, since the target is the stub's entry point.

## Comparison with higher-level mocking libraries

| Feature | Jest / Mockito | iigs-unit |
|---|---|---|
| Replace external call | Yes | Yes |
| Fixed return value | Yes | Yes |
| Return by call index | Yes | No |
| Argument matchers | Yes | No |
| Call count verification | Automatic | Manual (`r.mocks[n].length`) |
| Spy / call-through | Yes | No |
| Memory side effects | Yes (via callbacks) | No |
| Dynamic return based on input | Yes | No |
| Stack argument inspection | Yes | No (registers only) |

The reduced feature set is a direct consequence of the target environment. Assembly language has no reflection, no closures, and no garbage collector. The stub must be statically generated at code-generation time and must be expressible in a few dozen 65816 instructions. The goal is to make the common cases (stub a return value, verify a call happened) straightforward, not to replicate the full surface area of a dynamic language mock framework.

## Consequences

- Test authors who need per-invocation varying returns must write a small inline assembly snippet instead of using the `mocks` API.
- Test authors who need to assert exact call counts write `expect(r.mocks.Func).toHaveLength(N)`.
- The `record: true` flag has a non-trivial cost: the stub becomes approximately 25 instructions longer and calls back into the library (`AUnit_RecordCall`). Omit it when call history is not needed.
- The `'C'` record type was added to the AUNT packet format (version 1 is unchanged; existing parsers that skip unknown tags continue to work).
