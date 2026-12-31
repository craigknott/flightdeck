set(root "${CMAKE_CURRENT_LIST_DIR}/../../../..")
set(out "${root}/.work/blood/render")
set(src "${root}/wall/src")
set(qr "${root}/wall/lib/qrcodegen")
idf_component_register(WHOLE_ARCHIVE SRCS "compare.cpp" "${src}/card.cpp" "${src}/canvas.cpp"
    "${src}/screens.cpp" "${src}/words.cpp" "${qr}/qrcodegen.c"
    "../../../bindings/render.cpp" "../../../bindings/traps.cpp"
    INCLUDE_DIRS "${out}" "${src}" "${qr}")
add_prebuilt_library(render_blood "${out}/wall.a")
target_link_libraries(${COMPONENT_LIB} PRIVATE render_blood)
target_compile_options(${COMPONENT_LIB} PRIVATE -Os)
