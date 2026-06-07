*--------------------------------------------------------------
* sequence_funcs.s  -  Test fixtures for the sequence() API (Merlin32)
*--------------------------------------------------------------

*--------------------------------------------------------------
* AddOne - adds 1 to the incoming A value and returns it.
*--------------------------------------------------------------
AddOne
               inc   a
               rtl

*--------------------------------------------------------------
* Double - doubles the incoming A value and returns it.
*--------------------------------------------------------------
Double
               asl   a
               rtl

*--------------------------------------------------------------
* Accumulate - adds the incoming A value to the running total
* stored at AccumTotal, then returns the new total in A.
*--------------------------------------------------------------
Accumulate
               clc
               adc   AccumTotal
               sta   AccumTotal
               rtl

AccumTotal     dw    0
