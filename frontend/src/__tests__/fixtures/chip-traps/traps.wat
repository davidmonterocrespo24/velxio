;; One function per kind of WebAssembly trap, each named, for the words the
;; two engines that run chips say for them (velxio-prod #506): V8 in the
;; tab (chip-output.test.ts runs it) and wasmtime in the ESP32 worker
;; (wasmtime-trap-texts.json, checked by test_chip_output_events.py). Each
;; test assembles it (assembled-sha256.json has the bytes' hash).
(module
  (type $v (func))
  (type $i (func (result i32)))
  (memory 1)
  (table 2 funcref)
  (elem (i32.const 0) $do_unreachable)
  (func $do_unreachable (export "unreachable") unreachable)
  (func $do_oob (export "oob") (drop (i32.load (i32.const 9999999))))
  (func $do_divzero (export "divzero") (drop (i32.div_s (i32.const 1) (i32.const 0))))
  (func $do_remzero (export "remzero") (drop (i32.rem_s (i32.const 1) (i32.const 0))))
  (func $do_overflow (export "overflow") (drop (i32.div_s (i32.const 0x80000000) (i32.const -1))))
  (func $do_conv (export "conv") (drop (i32.trunc_f32_s (f32.const nan))))
  (func $do_convbig (export "convbig") (drop (i32.trunc_f32_s (f32.const 3e9))))
  (func $do_stack (export "stack") (call $do_stack))
  (func $do_nullcall (export "nullcall") (call_indirect (type $v) (i32.const 1)))
  (func $do_sigmismatch (export "sigmismatch") (drop (call_indirect (type $i) (i32.const 0))))
  (func $do_tableoob (export "tableoob") (call_indirect (type $v) (i32.const 5)))
)
