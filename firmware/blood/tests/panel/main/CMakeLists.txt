set(root "${CMAKE_CURRENT_LIST_DIR}/../../../..")
set(out "${root}/.work/blood/panel")
idf_component_register(SRCS "probe.cpp" "${root}/wall/src/film.cpp" "${root}/test/sha256.cpp"
    "${root}/blood/bindings/traps.cpp" INCLUDE_DIRS "${out}" "${root}/wall/src" WHOLE_ARCHIVE)
add_prebuilt_library(panel_blood "${out}/wall.a")
target_link_libraries(${COMPONENT_LIB} PRIVATE panel_blood)
