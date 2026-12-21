;; A chip whose setup logs "setup ran" and starts a 1 ms repeating timer whose
;; callback traps (velxio-prod #506): chip-output.test.ts runs it in the tab
;; and hosts it on an ESP32 board. The test assembles it (helpers/wat.ts).
(module
  (import "env" "memory" (memory 1))
  (import "env" "vx_timer_create" (func $tc (param i32 i32) (result i32)))
  (import "env" "vx_timer_start" (func $ts (param i32 i64 i32)))
  (import "env" "vx_log" (func $log (param i32)))
  (table (export "__indirect_function_table") 2 funcref)
  (elem (i32.const 1) $boom)
  (data (i32.const 16) "setup ran\0a\00")
  (func $boom (param i32) unreachable)
  (func (export "chip_setup")
    (call $log (i32.const 16))
    (call $ts (call $tc (i32.const 1) (i32.const 0)) (i64.const 1000000) (i32.const 1))))
