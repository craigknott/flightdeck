#include <stdlib.h>

extern "C" {
[[noreturn]] void __blood_trap_assertion_failed(const void*) { abort(); }
[[noreturn]] void __blood_trap_integer_overflow(const void*) { abort(); }
[[noreturn]] void __blood_trap_bounds_check(const void*) { abort(); }
[[noreturn]] void __blood_trap_division_by_zero(const void*) { abort(); }
}
