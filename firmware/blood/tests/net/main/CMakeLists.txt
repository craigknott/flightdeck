set(root "${CMAKE_CURRENT_LIST_DIR}/../../../..")
set(out "${root}/.work/blood/net")
set(src "${root}/wall/src")
idf_component_register(SRCS "../compare.cpp" "${src}/words.cpp" "${src}/discovery.cpp" "../../../bindings/traps.cpp"
    INCLUDE_DIRS "${out}" "${src}" WHOLE_ARCHIVE)
add_prebuilt_library(net_blood "${out}/wall.a")
target_link_libraries(${COMPONENT_LIB} PRIVATE net_blood)
target_compile_options(${COMPONENT_LIB} PRIVATE -Os -UNDEBUG)
