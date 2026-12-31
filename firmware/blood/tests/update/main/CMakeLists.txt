set(root "${CMAKE_CURRENT_LIST_DIR}/../../../..")
set(out "${root}/.work/blood/update")
idf_component_register(SRCS "compare.cpp" "../../../bindings/traps.cpp" "${root}/wall/src/words.cpp"
    INCLUDE_DIRS "${root}/wall/src" "${out}" WHOLE_ARCHIVE)
add_prebuilt_library(update_blood "${out}/wall.a")
target_link_libraries(${COMPONENT_LIB} PRIVATE update_blood)
target_compile_options(${COMPONENT_LIB} PRIVATE -Os)
