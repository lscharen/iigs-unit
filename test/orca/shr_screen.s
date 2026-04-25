*--------------------------------------------------------------
* test/orca/shr_screen.s
*
* FillSHR — writes a simple 8-color stripe pattern to the
* Apple IIgs Super HiRes screen ($E1/2000) and returns via RTL.
*
* SHR frame layout (relative to $E1/2000, 32 KB total):
*   $0000..$7CFF  pixel data   — 200 rows × 160 bytes
*   $7D00..$7DFF  SCBs         — one byte per scanline
*   $7E00..$7FFF  palettes     — 16 palettes × 32 bytes each
*
* Sets palette 0 with 8 distinct colors, zeros all 200 SCBs
* (palette 0, 320-mode), and fills all pixel data with $01
* (left pixel = color 0 / black, right pixel = color 1 / red).
*
* IIgs color word: bits 11:8=B, 7:4=G, 3:0=R (4-bit each)
*--------------------------------------------------------------
FillSHR       start
              rep   #$30
              longa on
              longi on

* Palette 0 at $E1/9E00 ($E12000 + $7E00) — 8 colors
              lda   #$0000
              sta   >$E19E00          ; color 0 = black
              lda   #$000F
              sta   >$E19E02          ; color 1 = red
              lda   #$00F0
              sta   >$E19E04          ; color 2 = green
              lda   #$00FF
              sta   >$E19E06          ; color 3 = yellow
              lda   #$0F00
              sta   >$E19E08          ; color 4 = blue
              lda   #$0F0F
              sta   >$E19E0A          ; color 5 = magenta
              lda   #$0FF0
              sta   >$E19E0C          ; color 6 = cyan
              lda   #$0FFF
              sta   >$E19E0E          ; color 7 = white

* Zero all 200 SCBs at $E1/9D00 ($E12000 + $7D00) — palette 0, 320-mode
* 100 word stores cover bytes 0..199 exactly
              ldx   #198
              lda   #$0000
ShrSCBLoop    sta   >$E19D00,x
              dex
              dex
              bpl   ShrSCBLoop

* Fill the screen with eight vertical stripes. Screen is 80 bytes wide, so each stripe is 10 bytes (20 pixels) wide.
              lda   #$7777
              ldx   #31998           ; 16000 word stores
              ldy   #5
ShrPixLoop    sta   >$E12000,x
              dey
              bne   Skip
              ldy   #5

              cmp   #$0000
              beq   Reset
              sec
              sbc   #$1111
              bra   Skip

Reset         lda   #$7777
Skip          dex
              dex
              bpl   ShrPixLoop

              rtl
              end
