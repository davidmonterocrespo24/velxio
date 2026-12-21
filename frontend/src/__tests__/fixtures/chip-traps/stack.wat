;; A chip whose functions take their frames on the C stack as clang compiles
;; them: each moves __stack_pointer down by its frame on entry and back on
;; return, so one that traps leaves it moved (velxio-prod #511). The app links
;; every chip with -Wl,--export=__stack_pointer (chip_compile.py) for its host
;; to put it back where the failed call found it: chip-stack.test.ts in the
;; tab, test_chip_stack_after_trap.py in the ESP32 worker. Each test assembles
;; it (assembled-sha256.json has the bytes' hash).
(module
  (import "env" "memory" (memory 1))
  (import "env" "vx_timer_create" (func $timer_create (param i32 i32) (result i32)))
  (import "env" "vx_timer_start" (func $timer_start (param i32 i64 i32)))
  (import "env" "vx_uart_attach" (func $uart_attach (param i32) (result i32)))
  (import "env" "vx_uart_write" (func $uart_write (param i32 i32 i32) (result i32)))
  (table (export "__indirect_function_table") 3 funcref)
  (elem (i32.const 1) $tick $on_tx_done)
  ;; The stack's top, where wasm-ld starts it.
  (global $__stack_pointer (export "__stack_pointer") (mut i32) (i32.const 65536))
  ;; void tick(void* user_data), a timer callback: a 16-byte frame, then a
  ;; failure inside it
  (func $tick (param i32)
    (global.set $__stack_pointer (i32.sub (global.get $__stack_pointer) (i32.const 16)))
    unreachable)
  ;; void on_tx_done(void* user_data): the same
  (func $on_tx_done (param i32)
    (global.set $__stack_pointer (i32.sub (global.get $__stack_pointer) (i32.const 16)))
    unreachable)
  ;; A 32-byte frame, kept in a local as clang keeps it, around one byte out
  ;; of the UART: its on_tx_done fails inside this frame. Where the stack
  ;; stands once the write is back goes to address 0.
  (func (export "send") (local i32)
    (global.set $__stack_pointer
      (local.tee 0 (i32.sub (global.get $__stack_pointer) (i32.const 32))))
    (drop (call $uart_write (i32.const 0) (i32.const 300) (i32.const 1)))
    (i32.store (i32.const 0) (global.get $__stack_pointer))
    (global.set $__stack_pointer (i32.add (local.get 0) (i32.const 32))))
  ;; Setup takes a 16-byte frame too, and divides by the word at 400, which
  ;; the data segment below sets to 1: a test that writes 0 there before
  ;; setup runs makes it fail inside its frame.
  (func (export "chip_setup") (local i32)
    (global.set $__stack_pointer
      (local.tee 0 (i32.sub (global.get $__stack_pointer) (i32.const 16))))
    (drop (i32.div_s (i32.const 1) (i32.load (i32.const 400))))
    ;; vx_uart_config (56 bytes) at 32: rx -1, tx -1, 9600 baud, on_tx_done 2
    (i32.store (i32.const 32) (i32.const -1))
    (i32.store (i32.const 36) (i32.const -1))
    (i32.store (i32.const 40) (i32.const 9600))
    (i32.store (i32.const 48) (i32.const 2))
    (drop (call $uart_attach (i32.const 32)))
    ;; a 1 ms repeating timer on tick
    (call $timer_start (call $timer_create (i32.const 1) (i32.const 0)) (i64.const 1000000) (i32.const 1))
    (global.set $__stack_pointer (i32.add (local.get 0) (i32.const 16))))
  (data (i32.const 400) "\01\00\00\00")
)
