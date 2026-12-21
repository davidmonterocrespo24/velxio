;; io-probe: the UART handles and the external ROM of the chip ABI, for the
;; cross-host io table (io-expectations.json; velxio-prod #497). The browser
;; suite (board-buses-abi-parity-io.test.ts) assembles it with helpers/wat.ts
;; and the worker suite (test_wasm_chip_abi_parity_io.py, through
;; io_probe_driver.py) with wasmtime's wat2wasm. assembled-sha256.json holds
;; the hash of the bytes and both suites check it, so both hosts run the same
;; module and no compiled module is committed.
;;
;; chip_setup registers six pins and attaches two UARTs: handle 0 on RX/TX
;; (user_data 0xA0) and handle 1 on RX2/TX2 (user_data 0xA1). late_attach,
;; called after chip_setup, attaches a third on RX3/TX3 (user_data 0xA2).
;; Each callback appends a record (kind, a, b) to the trace at 2048:
;; on_rx_byte (1, user_data, byte), and then it reads the ROM as cb_rom last
;; set it (nothing while that length is 0); on_tx_done (2, user_data, 0).
;; Once its two UARTs are attached, chip_setup writes the first
;; setup_write_n bytes of "ABCDEFGH" on handle setup_write_h (handle -1, which
;; no chip has, until the host sets them), and it ends with a ROM read as the
;; host set setup_off, setup_dst and setup_len (nothing while that length is
;; 0). The host sets these before chip_setup runs.
(module
  (import "env" "memory" (memory 1))
  (import "env" "vx_pin_register" (func $pin_register (param i32 i32) (result i32)))
  (import "env" "vx_uart_attach" (func $uart_attach (param i32) (result i32)))
  (import "env" "vx_uart_write" (func $uart_write (param i32 i32 i32) (result i32)))
  (import "env" "vx_rom_size" (func $rom_size (result i32)))
  (import "env" "vx_rom_read" (func $rom_read (param i32 i32 i32)))
  (table (export "__indirect_function_table") 3 funcref)
  (elem (i32.const 1) $on_rx_byte $on_tx_done)
  ;; the pins' names: RX at 64, TX at 67, RX2 at 70, TX2 at 74, RX3 at 78, TX3 at 82
  (data (i32.const 64) "RX\00TX\00RX2\00TX2\00RX3\00TX3\00")
  ;; what uart_write sends: the first n of these
  (data (i32.const 512) "ABCDEFGH")
  (global $h0 (mut i32) (i32.const -1))
  (global $h1 (mut i32) (i32.const -1))
  (global $tail (mut i32) (i32.const 2048))
  (global $cb_off (mut i32) (i32.const 0))
  (global $cb_dst (mut i32) (i32.const 0))
  (global $cb_len (mut i32) (i32.const 0))
  (global $setup_off (export "setup_off") (mut i32) (i32.const 0))
  (global $setup_dst (export "setup_dst") (mut i32) (i32.const 0))
  (global $setup_len (export "setup_len") (mut i32) (i32.const 0))
  (global $setup_write_h (export "setup_write_h") (mut i32) (i32.const -1))
  (global $setup_write_n (export "setup_write_n") (mut i32) (i32.const 0))
  ;; one trace record: kind, a, b
  (func $record (param i32 i32 i32)
    (i32.store (global.get $tail) (local.get 0))
    (i32.store offset=4 (global.get $tail) (local.get 1))
    (i32.store offset=8 (global.get $tail) (local.get 2))
    (global.set $tail (i32.add (global.get $tail) (i32.const 12))))
  ;; void on_rx_byte(void* user_data, uint8_t byte)
  (func $on_rx_byte (param i32 i32)
    (call $record (i32.const 1) (local.get 0) (local.get 1))
    (call $rom_read (global.get $cb_off) (global.get $cb_dst) (global.get $cb_len)))
  ;; void on_tx_done(void* user_data)
  (func $on_tx_done (param i32)
    (call $record (i32.const 2) (local.get 0) (i32.const 0)))
  ;; a vx_uart_config at the first argument: rx, tx, 9600 baud, on_rx_byte 1,
  ;; on_tx_done 2 and user_data; its reserved words stay 0
  (func $config (param i32 i32 i32 i32)
    (i32.store (local.get 0) (local.get 1))
    (i32.store offset=4 (local.get 0) (local.get 2))
    (i32.store offset=8 (local.get 0) (i32.const 9600))
    (i32.store offset=12 (local.get 0) (i32.const 1))
    (i32.store offset=16 (local.get 0) (i32.const 2))
    (i32.store offset=20 (local.get 0) (local.get 3)))
  (func (export "chip_setup")
    ;; pins 0 to 5: the RX pins VX_INPUT (0), the TX pins VX_OUTPUT_HIGH (17)
    (drop (call $pin_register (i32.const 64) (i32.const 0)))
    (drop (call $pin_register (i32.const 67) (i32.const 17)))
    (drop (call $pin_register (i32.const 70) (i32.const 0)))
    (drop (call $pin_register (i32.const 74) (i32.const 17)))
    (drop (call $pin_register (i32.const 78) (i32.const 0)))
    (drop (call $pin_register (i32.const 82) (i32.const 17)))
    (call $config (i32.const 128) (i32.const 0) (i32.const 1) (i32.const 0xA0))
    (call $config (i32.const 192) (i32.const 2) (i32.const 3) (i32.const 0xA1))
    (call $config (i32.const 256) (i32.const 4) (i32.const 5) (i32.const 0xA2))
    (global.set $h0 (call $uart_attach (i32.const 128)))
    (global.set $h1 (call $uart_attach (i32.const 192)))
    (drop (call $uart_write (global.get $setup_write_h) (i32.const 512) (global.get $setup_write_n)))
    (call $rom_read (global.get $setup_off) (global.get $setup_dst) (global.get $setup_len)))
  (func (export "handle0") (result i32) (global.get $h0))
  (func (export "handle1") (result i32) (global.get $h1))
  ;; the third UART, attached after chip_setup
  (func (export "late_attach") (result i32) (call $uart_attach (i32.const 256)))
  ;; vx_uart_write(handle, "ABCDEFGH", n)
  (func (export "uart_write") (param i32 i32) (result i32)
    (call $uart_write (local.get 0) (i32.const 512) (local.get 1)))
  (func (export "rom_size") (result i32) (call $rom_size))
  (func (export "rom_read") (param i32 i32 i32)
    (call $rom_read (local.get 0) (local.get 1) (local.get 2)))
  ;; what on_rx_byte reads of the ROM from now on
  (func (export "cb_rom") (param i32 i32 i32)
    (global.set $cb_off (local.get 0))
    (global.set $cb_dst (local.get 1))
    (global.set $cb_len (local.get 2)))
  (func (export "scratch_ptr") (result i32) (i32.const 1024))
  (func (export "trace_ptr") (result i32) (i32.const 2048))
  (func (export "trace_end") (result i32) (global.get $tail))
  (func (export "trace_clear") (global.set $tail (i32.const 2048))))
