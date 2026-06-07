*--------------------------------------------------------------
* mock_caller.s  -  Test fixtures for the mocking feature (ORCA/M)
*
* These functions have external dependencies (ExtFunc, ExtFuncB)
* that are expected to be satisfied by mock stubs at test time.
*--------------------------------------------------------------

*--------------------------------------------------------------
* MockOnce - calls ExtFunc once and returns its result unchanged.
* The incoming A register is passed through to ExtFunc.
*--------------------------------------------------------------
MockOnce       start
               jsl    ExtFunc
               rtl
               end

*--------------------------------------------------------------
* MockTwice - calls ExtFunc twice with A=0 then A=1.
* Returns whatever ExtFunc returned on the second call.
*--------------------------------------------------------------
MockTwice      start
               lda    #$0000
               jsl    ExtFunc
               lda    #$0001
               jsl    ExtFunc
               rtl
               end

*--------------------------------------------------------------
* MockDouble - calls ExtFunc and doubles its return value.
*--------------------------------------------------------------
MockDouble     start
               jsl    ExtFunc
               asl    a
               rtl
               end
