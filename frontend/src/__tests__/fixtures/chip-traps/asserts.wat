;; asserts.c as the app compiles it, in what the Output panel reads of it
;; (velxio-prod #506). The module is named "chip.wasm", as every chip the app
;; compiles is, and V8 and Firefox write that name before each function's.
;; A failed assert writes its condition to stderr, then traps in abort(),
;; called from __assert_fail(), called from the timer callback check().
;; chip-output.test.ts runs this one in the tab (the test assembles it,
;; helpers/wat.ts); test_chip_output_events.py compiles asserts.c and checks
;; that wasmtime names the same module and frames for both. Unlike asserts.c,
;; check() fails on its first reading.
(module $chip.wasm
  (import "env" "memory" (memory 1))
  (import "env" "vx_timer_create" (func $vx_timer_create (param i32 i32) (result i32)))
  (import "env" "vx_timer_start" (func $vx_timer_start (param i32 i64 i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (table (export "__indirect_function_table") 2 funcref)
  (elem (i32.const 1) $check)
  ;; one iovec at 32: the message at 64, 51 bytes
  (data (i32.const 32) "\40\00\00\00\33\00\00\00")
  (data (i32.const 64) "Assertion failed: readings < 2 (chip.c: check: 18)\0a")
  (func $abort unreachable)
  ;; fd_write(stderr, the iovec, 1, the count written at 48), then abort()
  (func $__assert_fail
    (drop (call $fd_write (i32.const 2) (i32.const 32) (i32.const 1) (i32.const 48)))
    (call $abort))
  ;; static void check(void* user_data): assert(readings < 2)
  (func $check (param i32) (call $__assert_fail))
  (func $chip_setup (export "chip_setup")
    (call $vx_timer_start (call $vx_timer_create (i32.const 1) (i32.const 0)) (i64.const 1000000) (i32.const 1))))
