*--------------------------------------------------------------
* mock_caller.s  -  Test fixtures for the mocking feature (Merlin32)
*
* These functions have external dependencies (ExtFunc) that are
* expected to be satisfied by mock stubs at test time.
*--------------------------------------------------------------

*--------------------------------------------------------------
* MockOnce - calls ExtFunc once and returns its result unchanged.
* The incoming A register is passed through to ExtFunc.
*--------------------------------------------------------------
MockOnce
               jsl    ExtFunc
               rtl

*--------------------------------------------------------------
* MockTwice - calls ExtFunc twice with A=0 then A=1.
* Returns whatever ExtFunc returned on the second call.
*--------------------------------------------------------------
MockTwice
               lda    #$0000
               jsl    ExtFunc
               lda    #$0001
               jsl    ExtFunc
               rtl

*--------------------------------------------------------------
* MockDouble - calls ExtFunc and doubles its return value.
*--------------------------------------------------------------
MockDouble
               jsl    ExtFunc
               asl    a
               rtl
