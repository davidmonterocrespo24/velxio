;; A chip each of whose callbacks traps, for the kind each host names when a
;; callback fails (velxio-prod #506): chip-output.test.ts in the tab,
;; test_chip_output_events.py in the ESP32 worker. Each callback has its C
;; signature from velxio-chip.h, and takes a 16-byte frame on the C stack
;; before it traps, which each host puts back (velxio-prod #511). Each test
;; assembles it (assembled-sha256.json has the bytes' hash).
(module
  (import "env" "memory" (memory 1))
  (import "env" "vx_uart_attach" (func $uart_attach (param i32) (result i32)))
  (import "env" "vx_uart_write" (func $uart_write (param i32 i32 i32) (result i32)))
  (import "env" "vx_i2c_attach" (func $i2c_attach (param i32) (result i32)))
  (import "env" "vx_spi_attach" (func $spi_attach (param i32) (result i32)))
  (import "env" "vx_spi_start" (func $spi_start (param i32 i32 i32)))
  (import "env" "vx_spi_stop" (func $spi_stop (param i32)))
  (table (export "__indirect_function_table") 8 funcref)
  (elem (i32.const 1) $on_rx_byte $on_tx_done $on_connect $on_exchange $on_pin $on_done $on_stop)
  (global $__stack_pointer (export "__stack_pointer") (mut i32) (i32.const 65536))
  ;; void on_rx_byte(void* user_data, uint8_t byte)
  (func $on_rx_byte (param i32 i32) (global.set $__stack_pointer (i32.sub (global.get $__stack_pointer) (i32.const 16))) unreachable)
  ;; void on_tx_done(void* user_data)
  (func $on_tx_done (param i32) (global.set $__stack_pointer (i32.sub (global.get $__stack_pointer) (i32.const 16))) unreachable)
  ;; bool on_connect(void* user_data, uint32_t address, bool read)
  (func $on_connect (param i32 i32 i32) (result i32) (global.set $__stack_pointer (i32.sub (global.get $__stack_pointer) (i32.const 16))) unreachable)
  ;; uint8_t on_exchange(void* user_data, uint8_t mosi)
  (func $on_exchange (param i32 i32) (result i32) (global.set $__stack_pointer (i32.sub (global.get $__stack_pointer) (i32.const 16))) unreachable)
  ;; void watch(void* user_data, vx_pin pin, uint32_t value)
  (func $on_pin (param i32 i32 i32) (global.set $__stack_pointer (i32.sub (global.get $__stack_pointer) (i32.const 16))) unreachable)
  ;; void on_done(void* user_data, uint8_t* buffer, uint32_t count)
  (func $on_done (param i32 i32 i32) (global.set $__stack_pointer (i32.sub (global.get $__stack_pointer) (i32.const 16))) unreachable)
  ;; void on_stop(void* user_data)
  (func $on_stop (param i32) (global.set $__stack_pointer (i32.sub (global.get $__stack_pointer) (i32.const 16))) unreachable)
  ;; a keyboard chip's set_key(offset, down)
  (func (export "set_key") (param i32 i32) (global.set $__stack_pointer (i32.sub (global.get $__stack_pointer) (i32.const 16))) unreachable)
  ;; one byte out of the UART: its on_tx_done runs
  (func (export "send")
    (drop (call $uart_write (i32.const 0) (i32.const 300) (i32.const 1))))
  ;; a one-byte frame on the second SPI handle: its on_done runs at the end
  (func (export "spi_go")
    (call $spi_start (i32.const 1) (i32.const 300) (i32.const 1)))
  ;; the frame ended where it stands, as CS rising does: on_done runs too
  (func (export "spi_halt")
    (call $spi_stop (i32.const 1)))
  (func (export "chip_setup")
    ;; vx_uart_config (56 bytes) at 32: rx -1, tx -1, 9600 baud, on_rx_byte 1, on_tx_done 2
    (i32.store (i32.const 32) (i32.const -1))
    (i32.store (i32.const 36) (i32.const -1))
    (i32.store (i32.const 40) (i32.const 9600))
    (i32.store (i32.const 44) (i32.const 1))
    (i32.store (i32.const 48) (i32.const 2))
    (drop (call $uart_attach (i32.const 32)))
    ;; vx_i2c_config (64 bytes) at 96: address 0x40, scl -1, sda -1,
    ;; on_connect 3, on_stop 7
    (i32.store8 (i32.const 96) (i32.const 0x40))
    (i32.store (i32.const 100) (i32.const -1))
    (i32.store (i32.const 104) (i32.const -1))
    (i32.store (i32.const 108) (i32.const 3))
    (i32.store (i32.const 120) (i32.const 7))
    (drop (call $i2c_attach (i32.const 96)))
    ;; vx_spi_config (60 bytes) at 160: sck, mosi, miso, cs -1, on_exchange 4
    (i32.store (i32.const 160) (i32.const -1))
    (i32.store (i32.const 164) (i32.const -1))
    (i32.store (i32.const 168) (i32.const -1))
    (i32.store (i32.const 172) (i32.const -1))
    (i32.store (i32.const 188) (i32.const 4))
    (drop (call $spi_attach (i32.const 160)))
    ;; a second vx_spi_config at 224: sck, mosi, miso, cs -1, on_done 6
    (i32.store (i32.const 224) (i32.const -1))
    (i32.store (i32.const 228) (i32.const -1))
    (i32.store (i32.const 232) (i32.const -1))
    (i32.store (i32.const 236) (i32.const -1))
    (i32.store (i32.const 244) (i32.const 6))
    (drop (call $spi_attach (i32.const 224))))
)
