set(qr "${CMAKE_CURRENT_LIST_DIR}/../../../wall/lib/qrcodegen")
idf_component_register(SRCS "${qr}/qrcodegen.c" INCLUDE_DIRS "${qr}"
    REQUIRES app_update esp_driver_gpio esp_timer esp_wifi esp_event nvs_flash esp_netif
    esp_http_server esp-tls esp_lcd esp_hw_support esp_partition spi_flash lwip mbedtls)
target_link_options(${COMPONENT_LIB} INTERFACE
    "SHELL:-Wl,--whole-archive $ENV{WALL_OUT}/wall.a -Wl,--no-whole-archive"
    "LINKER:--defsym=direct_setup=fd_blood_setup"
    "LINKER:--defsym=direct_loop=fd_blood_loop"
    "LINKER:--defsym=direct_button=fd_blood_button"
    "LINKER:--defsym=direct_portal=fd_blood_portal_request"
    "LINKER:--defsym=__blood_trap_assertion_failed=abort"
    "LINKER:--defsym=__blood_trap_bounds_check=abort"
    "LINKER:--defsym=__blood_trap_division_by_zero=abort"
    "LINKER:--defsym=__blood_trap_integer_overflow=abort")
