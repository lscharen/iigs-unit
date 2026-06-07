*--------------------------------------------------------------
* sequence_funcs.s  -  Test fixtures for the sequence() API (ORCA/M)
*--------------------------------------------------------------

*--------------------------------------------------------------
* AddOne - adds 1 to the incoming A value and returns it.
*--------------------------------------------------------------
AddOne         start
               inc   a
               rtl
               end

*--------------------------------------------------------------
* Double - doubles the incoming A value and returns it.
*--------------------------------------------------------------
Double         start
               asl   a
               rtl
               end

*--------------------------------------------------------------
* Accumulate - adds the incoming A value to the running total
* stored at AccumTotal, then returns the new total in A.
*--------------------------------------------------------------
Accumulate     start
               clc
               adc   AccumTotal
               sta   AccumTotal
               rtl
               end

AccumTotal     start
               dc    i2'0'
               end
