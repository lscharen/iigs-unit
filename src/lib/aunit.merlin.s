*--------------------------------------------------------------
* aunit/lib/aunit.merlin.s  -  AUnit assembly runtime (Merlin32)
*
* Merlin32 syntax for use with runAssemblyTest/runGeneratedTest
* when config/opts assembler = 'merlin32'.
*
* Include via a PUT directive in your master source file:
*   put  /absolute/path/to/aunit.merlin.s
*
* io.merlin.s must also be included (provides savedata).
*
* All code assumes REP #$30 (16-bit A and X/Y) is active on
* entry to each routine, exactly as in the ORCA/M version.
*
* Multi-bank design: the library segment may be loaded at a
* different bank from the test-harness segment.  Every exported
* function begins with  phb / phk / plb  so that the data bank
* register (B) equals the program-counter bank (K) — the
* library's own bank — for the duration of the call.  The
* caller's B is saved on the stack by PHB and restored by PLB
* immediately before RTL.
*
* Source data passed to AUnit_AppendMem / AUnit_AppendValue is
* always in the caller's bank (the test-harness bank).  Those
* functions read the caller's saved B from the stack (1,s after
* PHB/PHK/PLB) to supply the source-bank byte to the cross-bank
* copy loop.
*
* MVN is not used because source and destination are in different
* banks.  A byte-by-byte loop via 24-bit long-indirect pointers
* at bank-0 scratch locations $00F8-$00FE is used instead.
*
* This file has no segment wrappers (no REL / start / end).
* It is a plain textual include; the enclosing master source
* file provides the REL directive and TYP S16 link file entry.
*
* Call sequence:
*   jsl   AUnit_Init
*   jsl   FunctionUnderTest
*   php                         ; save P immediately after return
*   rep   #$30
*   jsl   AUnit_CaptureRegs     ; appends 'R' record
*   lda   #srcAddr
*   ldx   #byteCount
*   jsl   AUnit_AppendMem       ; appends 'M' record
*   jsl   AUnit_WriteResults    ; writes out.dat
*--------------------------------------------------------------

*--------------------------------------------------------------
* AUnit_Init - stamp header, reset write index and record count.
* Captures the library bank into _AU_Bank for savedata.
* Preserves A, X, Y.
*--------------------------------------------------------------
AUnit_Init     ENT
              phb
              phk
              plb               ; DBR = library bank
              pha
              rep   #$30

              lda   #$5541           ; 'AU'
              sta   _AU_Buf+0
              lda   #$544E           ; 'NT'
              sta   _AU_Buf+2
              lda   #$0001           ; version=1, status=0
              sta   _AU_Buf+4
              lda   #0
              sta   _AU_Buf+6        ; record count placeholder
              sta   _AU_WrIdx
              sta   _AU_RecCount

* capture library bank (K) into _AU_Bank for savedata
              sep   #$20
              phk
              pla                    ; pull K byte (8-bit pla)
              rep   #$20
              and   #$00FF
              sta   _AU_Bank

              pla
              plb               ; restore caller's DBR
              rtl

*--------------------------------------------------------------
* AUnit_CaptureRegs - append 'R' register record.
*
* Requirements:
*   REP #$30 active.  Caller did PHP right after the tested
*   function returned, then rep #$30, then jsl AUnit_CaptureRegs.
*
*   Stack layout on entry (before PHB/PHK/PLB):
*     SP+1..3 = our return addr;  SP+4 = saved P byte.
*
*   After PHB/PHK/PLB one extra byte is on the stack:
*     SP+1 = saved B;  SP+2..4 = return addr;  SP+5 = saved P.
*
* Returns A, X, Y = tested function's output values.
*--------------------------------------------------------------
AUnit_CaptureRegs ENT
              phb
              phk
              plb               ; DBR = library bank
              rep   #$30
              sta   _AU_SA
              txa
              sta   _AU_SX
              tya
              sta   _AU_SY

* P: stack offset +5 (phb(1) + return addr(3) + saved P(1))
              lda   5,s
              and   #$00FF
              sta   _AU_SP

* DP
              phd
              pla
              sta   _AU_SDP

* DBR: read caller's B from where PHB saved it (SP+1, after phd/pla restores SP)
              sep   #$20
              lda   1,s
              rep   #$20
              and   #$00FF
              sta   _AU_SDBR

* K: read caller's K from the bank byte of our return address (SP+4)
              sep   #$20
              lda   4,s
              rep   #$20
              and   #$00FF
              sta   _AU_SK

* SP: undo PHP(1) + JSL here(3) + PHB(1) = +5
              tsc
              clc
              adc   #5
              sta   _AU_SSP

              ldx   _AU_WrIdx

* emit 'R' tag as low byte of 16-bit write
              lda   #'R'             ; $0052
              sta   _AU_Buf+8,x
              lda   #16
              sta   _AU_Buf+9,x

* emit 8 fields starting at WrIdx+11
              lda   _AU_SA
              sta   _AU_Buf+11,x
              lda   _AU_SX
              sta   _AU_Buf+13,x
              lda   _AU_SY
              sta   _AU_Buf+15,x
              lda   _AU_SP
              sta   _AU_Buf+17,x
              lda   _AU_SDP
              sta   _AU_Buf+19,x
              lda   _AU_SSP
              sta   _AU_Buf+21,x
              lda   _AU_SDBR
              sta   _AU_Buf+23,x
              lda   _AU_SK
              sta   _AU_Buf+25,x

* advance WrIdx by 3 (header) + 16 (payload) = 19
              txa
              clc
              adc   #19
              sta   _AU_WrIdx

              lda   _AU_RecCount
              inc   a
              sta   _AU_RecCount

* restore tested function's outputs
              lda   _AU_SA
              ldx   _AU_SX
              ldy   _AU_SY
              plb               ; restore caller's DBR
              rtl

*--------------------------------------------------------------
* AUnit_AppendMem - append 'M' memory snapshot record.
* Source resides in the caller's bank (the test-harness bank).
*
* In (16-bit mode):
*   A = source address (low word)
*   X = byte count (1..32700)
*
* Corrupts A, X, Y.
*--------------------------------------------------------------
AUnit_AppendMem ENT
              phb
              phk
              plb               ; DBR = library bank
              rep   #$30
              sta   _AU_MA           ; source address
              txa
              sta   _AU_ML           ; byte count

* save caller's bank immediately (1,s = B saved by PHB at entry)
              sep   #$20
              lda   1,s
              sta   _AU_MB           ; source bank = caller's bank
              rep   #$20

* payload length = 5 (bank+addr+len) + byteCount
              txa
              clc
              adc   #5
              sta   _AU_MT

              ldx   _AU_WrIdx

* emit 'M' tag
              lda   #'M'             ; $004D
              sta   _AU_Buf+8,x
              lda   _AU_MT
              sta   _AU_Buf+9,x

* mem-record header: bank(1) addrLo(2) length(2)
              lda   _AU_MB           ; caller's bank (source bank)
              sta   _AU_Buf+11,x
              lda   _AU_MA
              sta   _AU_Buf+12,x
              lda   _AU_ML
              sta   _AU_Buf+14,x

* advance WrIdx by 3+5=8
              txa
              clc
              adc   #8
              sta   _AU_WrIdx

              lda   _AU_ML
              beq   _AU_AppMDone

* compute dest address = _AU_Buf+8+WrIdx (library bank)
              lda   _AU_WrIdx
              clc
              adc   #_AU_Buf+8
              sta   _AU_MA2

* advance WrIdx before copy
              lda   _AU_WrIdx
              clc
              adc   _AU_ML
              sta   _AU_WrIdx

* cross-bank byte copy via 24-bit long-indirect pointers in bank-0 scratch
              phd
              lda   #0
              tcd               ; DP = 0 for [dp],y long-indirect

              lda   _AU_MA
              sta   >$0000F8         ; source lo 16
              sep   #$20
              lda   _AU_MB
              sta   >$0000FA         ; source bank
              rep   #$20

              lda   _AU_MA2
              sta   >$0000FC         ; dest lo 16
              sep   #$20
              phk
              pla               ; K = library bank = dest bank
              sta   >$0000FE
              rep   #$20

              lda   _AU_ML
              dec   a           ; count-1
              tay               ; Y = loop counter
_AU_AppMCopy
              sep   #$20
              lda   [$F8],y     ; read from source bank
              sta   [$FC],y     ; write to library bank
              rep   #$20
              dey
              bpl   _AU_AppMCopy

              pld               ; restore DP

_AU_AppMDone
              lda   _AU_RecCount
              inc   a
              sta   _AU_RecCount
              plb               ; restore caller's DBR
              rtl

*--------------------------------------------------------------
* AUnit_AppendMemAt - append 'M' memory snapshot from any bank.
*
* Like AUnit_AppendMem but the source bank is supplied by the
* caller.  Uses [dp],Y long-indirect with DP=0; source/dest
* 24-bit pointers live at bank-0 $00F8-$00FD (assumed scratch).
* Byte count must be even.
*
* In (16-bit mode):
*   A = source address (low word)
*   X = byte count (even, 2..32700)
*   Y = source bank
*
* Corrupts A, X, Y.
*--------------------------------------------------------------
AUnit_AppendMemAt ENT
              phb
              phk
              plb               ; DBR = library bank
              rep   #$30
              sta   _AU_MA
              txa
              sta   _AU_ML
              tya
              and   #$00FF
              sta   _AU_MB

              txa
              clc
              adc   #5
              sta   _AU_MT

              ldx   _AU_WrIdx

              lda   #'M'
              sta   _AU_Buf+8,x
              lda   _AU_MT
              sta   _AU_Buf+9,x

              lda   _AU_MB
              sta   _AU_Buf+11,x
              lda   _AU_MA
              sta   _AU_Buf+12,x
              lda   _AU_ML
              sta   _AU_Buf+14,x

              txa
              clc
              adc   #8
              sta   _AU_WrIdx

              lda   _AU_ML
              beq   _AU_AppMAtDone

              lda   _AU_WrIdx
              clc
              adc   #_AU_Buf+8
              sta   _AU_MA2

              lda   _AU_WrIdx
              clc
              adc   _AU_ML
              sta   _AU_WrIdx

              phd
              lda   #0
              tcd

              lda   _AU_MA
              sta   >$0000F8
              lda   _AU_MB
              sep   #$20
              sta   >$0000FA
              rep   #$20

              lda   _AU_MA2
              sta   >$0000FC
              lda   _AU_Bank
              sep   #$20
              sta   >$0000FE
              rep   #$20

              lda   _AU_ML
              sec
              sbc   #2
              tay
_AU_AppMAtLoop
              lda   [$F8],y
              sta   [$FC],y
              dey
              dey
              bpl   _AU_AppMAtLoop

              pld

_AU_AppMAtDone
              lda   _AU_RecCount
              inc   a
              sta   _AU_RecCount
              plb               ; restore caller's DBR
              rtl

*--------------------------------------------------------------
* AUnit_AppendValue - append 'V' named 16-bit value record.
*
* In (16-bit mode):
*   A = value
*   X = address of name string in caller's bank (not null-terminated)
*   Y = name length in bytes
*
* Corrupts A, X, Y.
*--------------------------------------------------------------
AUnit_AppendValue ENT
              phb
              phk
              plb               ; DBR = library bank
              rep   #$30
              sta   _AU_MA          ; value
              txa
              sta   _AU_SA          ; name address
              tya
              sta   _AU_ML          ; name length

* save caller's bank immediately (1,s = B saved by PHB at entry)
              sep   #$20
              lda   1,s
              sta   _AU_MB          ; source bank = caller's bank
              rep   #$20

* payload = 1 (nameLen) + nameLen + 2 (value)
* A was clobbered by the 8-bit bank-byte load above; reload from _AU_ML
              lda   _AU_ML
              clc
              adc   #3
              sta   _AU_MT

              ldx   _AU_WrIdx

* emit 'V' tag
              lda   #'V'             ; $0056
              sta   _AU_Buf+8,x
              lda   _AU_MT
              sta   _AU_Buf+9,x

* nameLen byte at WrIdx+11
              lda   _AU_ML
              sta   _AU_Buf+11,x

* advance WrIdx by 4 (3 hdr + 1 nameLen byte)
              txa
              clc
              adc   #4
              sta   _AU_WrIdx

              lda   _AU_ML
              beq   _AU_AppVSkip

* cross-bank byte copy of name string (source in caller's bank)
              lda   _AU_WrIdx
              clc
              adc   #_AU_Buf+8
              sta   _AU_MA2          ; dest lo 16

              lda   _AU_WrIdx
              clc
              adc   _AU_ML
              sta   _AU_WrIdx        ; advance WrIdx before copy

              phd
              lda   #0
              tcd               ; DP = 0

              lda   _AU_SA
              sta   >$0000F8         ; source lo 16 (name address)
              sep   #$20
              lda   _AU_MB
              sta   >$0000FA         ; source bank = caller's bank
              rep   #$20

              lda   _AU_MA2
              sta   >$0000FC         ; dest lo 16
              sep   #$20
              phk
              pla               ; K = library bank = dest bank
              sta   >$0000FE
              rep   #$20

              lda   _AU_ML
              dec   a           ; count-1
              tay
_AU_AppVCopy
              sep   #$20
              lda   [$F8],y
              sta   [$FC],y
              rep   #$20
              dey
              bpl   _AU_AppVCopy

              pld

_AU_AppVSkip  anop
* write value word at current WrIdx
              ldx   _AU_WrIdx
              lda   _AU_MA
              sta   _AU_Buf+8,x

              lda   _AU_WrIdx
              clc
              adc   #2
              sta   _AU_WrIdx

              lda   _AU_RecCount
              inc   a
              sta   _AU_RecCount
              plb               ; restore caller's DBR
              rtl

*--------------------------------------------------------------
* AUnit_WriteResults - finalize and write out.dat.
* Returns carry set on GS/OS error.
*--------------------------------------------------------------
AUnit_WriteResults ENT
              phb
              phk
              plb               ; DBR = library bank
              rep   #$30

              lda   _AU_RecCount
              sta   _AU_Buf+6        ; patch record count

* total bytes = 8 (header) + WrIdx
              lda   _AU_WrIdx
              clc
              adc   #8
              tay                    ; Y = byte count

              lda   #_AU_Buf         ; low 16 bits of buffer addr
              ldx   _AU_Bank         ; library bank captured at Init
              jsl   savedata
              plb               ; restore caller's DBR
              rtl

*--------------------------------------------------------------
* AUnit_Fail - set error status and write results.
* In (16-bit mode): A = error code 1..255
*--------------------------------------------------------------
AUnit_Fail     ENT
              phb
              phk
              plb               ; DBR = library bank
              and   #$00FF
              sep   #$20
              sta   _AU_Buf+5        ; status byte (8-bit store)
              rep   #$20
              jsl   AUnit_WriteResults
              plb               ; restore caller's DBR
              rtl

*--------------------------------------------------------------
* AUnit_RecordCall - append 'C' mock call record.
*
* Called by a recording mock stub after it has saved the
* caller's incoming registers to _AU_MkRegs.
*
* In (16-bit mode): A = mock index (0-based)
*
* 'C' payload (18 bytes):
*   mockId(2) A(2) X(2) Y(2) P(2) DP(2) SP(2) DBR(2) K(2)
*
* Corrupts A, X.
*--------------------------------------------------------------
AUnit_RecordCall ENT
              phb
              phk
              plb               ; DBR = library bank
              rep   #$30
              sta   _AU_MkID

              ldx   _AU_WrIdx

* header: 'C' tag as low byte of 16-bit write, then payloadLen
              lda   #'C'             ; $0043
              sta   _AU_Buf+8,x
              lda   #18
              sta   _AU_Buf+9,x

* payload: mockId then 8 register words from _AU_MkRegs
              lda   _AU_MkID
              sta   _AU_Buf+11,x     ; mockId
              lda   _AU_MkRegs+0
              sta   _AU_Buf+13,x     ; A
              lda   _AU_MkRegs+2
              sta   _AU_Buf+15,x     ; X
              lda   _AU_MkRegs+4
              sta   _AU_Buf+17,x     ; Y
              lda   _AU_MkRegs+6
              sta   _AU_Buf+19,x     ; P
              lda   _AU_MkRegs+8
              sta   _AU_Buf+21,x     ; DP
              lda   _AU_MkRegs+10
              sta   _AU_Buf+23,x     ; SP
              lda   _AU_MkRegs+12
              sta   _AU_Buf+25,x     ; DBR
              lda   _AU_MkRegs+14
              sta   _AU_Buf+27,x     ; K

* advance WrIdx by 3 (header) + 18 (payload) = 21
              txa
              clc
              adc   #21
              sta   _AU_WrIdx

              lda   _AU_RecCount
              inc   a
              sta   _AU_RecCount
              plb               ; restore caller's DBR
              rtl

*--------------------------------------------------------------
* Scratch variables
*--------------------------------------------------------------
_AU_SA        ds    2                ; saved A / name address
_AU_SX        ds    2
_AU_SY        ds    2
_AU_SP        ds    2                ; saved P flags
_AU_SDP       ds    2
_AU_SSP       ds    2
_AU_SDBR      ds    2
_AU_SK        ds    2
_AU_MA        ds    2                ; address or value scratch
_AU_ML        ds    2                ; length scratch
_AU_MT        ds    2                ; payload length / temp
_AU_MB        ds    2                ; source bank scratch
_AU_MA2       ds    2                ; dest lo-word scratch
_AU_WrIdx     ds    2                ; byte offset into _AU_Buf+8
_AU_RecCount  ds    2
_AU_Bank      ds    2                ; library bank captured at AUnit_Init
_AU_MkRegs    ENT
              ds    16               ; register save area for mock stubs: A X Y P DP SP DBR K
_AU_MkID      ds    2                ; mock index scratch for AUnit_RecordCall

*--------------------------------------------------------------
* Result buffer (40 KB — large enough for a full SHR capture)
*--------------------------------------------------------------
_AU_Buf       ds    40960
