set(root "${CMAKE_CURRENT_LIST_DIR}/../../../..")
set(out "${root}/.work/blood/app")
set(qr "${root}/wall/lib/qrcodegen")
idf_component_register(WHOLE_ARCHIVE SRCS "main.cpp" "${root}/test/sha256.cpp"
    "../../../bindings/crypto.cpp" "../../../bindings/render.cpp" "../../../bindings/traps.cpp"
    "${qr}/qrcodegen.c" INCLUDE_DIRS "${out}" "${root}/wall/src" "${qr}")
set(vectors "${CMAKE_CURRENT_BINARY_DIR}/vectors.h")
add_custom_command(OUTPUT "${vectors}" COMMAND "${PYTHON}" "${CMAKE_CURRENT_SOURCE_DIR}/vectors.py" "${vectors}"
    DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/vectors.py" VERBATIM)
target_sources(${COMPONENT_LIB} PRIVATE "${vectors}")
target_include_directories(${COMPONENT_LIB} PRIVATE "${CMAKE_CURRENT_BINARY_DIR}")
add_prebuilt_library(loop_blood "${out}/wall.a")
target_link_libraries(${COMPONENT_LIB} PRIVATE loop_blood)
target_compile_options(${COMPONENT_LIB} PRIVATE -Os)
