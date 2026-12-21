// A chip whose timer callback check() asserts on its second reading
// (velxio-prod #506). wasi-libc's assert prints its condition, then aborts:
// an unreachable trap in abort(), called from __assert_fail(), called from
// check(). The app compiles it (chip_compile_service.compile) into a module
// named "chip.wasm", which V8 and Firefox write before each of its functions'
// names. The tab's test (chip-output.test.ts) runs asserts.wat, which stands
// for it; test_chip_output_events.py compiles this file and checks that both
// say and trap the same.
#include "velxio-chip.h"
#include <assert.h>
#include <stdio.h>

static int readings = 0;

static void check(void* user_data) {
  (void)user_data;
  readings++;
  assert(readings < 2);
}

void chip_setup(void) {
  printf("ready\n");
  vx_timer_start(vx_timer_create(check, NULL), 1000000, true);
}
