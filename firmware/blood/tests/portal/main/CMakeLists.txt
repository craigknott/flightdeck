set(firmware "${CMAKE_CURRENT_LIST_DIR}/../../../..")
set(out "${firmware}/.work/blood/portal")
idf_component_register(SRCS "../compare.cpp" "../../../bindings/portal.cpp" "../../../bindings/traps.cpp" "${firmware}/wall/src/words.cpp"
    INCLUDE_DIRS "${out}/include" "${firmware}/test/arduino" "${firmware}/wall/src" WHOLE_ARCHIVE)
target_compile_definitions(${COMPONENT_LIB} PRIVATE Stream=Print)
add_prebuilt_library(portal_blood "${out}/wall.a")
target_link_libraries(${COMPONENT_LIB} PRIVATE portal_blood)
