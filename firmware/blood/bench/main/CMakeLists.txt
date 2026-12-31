set(src "${CMAKE_CURRENT_LIST_DIR}/../../../wall/src")
set(out "${CMAKE_CURRENT_LIST_DIR}/../../../.work/blood")
idf_component_register(SRCS "compare.cpp" "stock.cpp" "${src}/feed.cpp" "${src}/film.cpp"
    "${src}/card.cpp" "${src}/sign.cpp" "../../../test/sha256.cpp"
    INCLUDE_DIRS "${src}" "${out}/include")
target_compile_definitions(${COMPONENT_LIB} PRIVATE FD_BLOOD_PICTURE)
add_prebuilt_library(wall_blood "${out}/wall.a")
target_link_libraries(${COMPONENT_LIB} PRIVATE wall_blood)
target_compile_options(${COMPONENT_LIB} PRIVATE -Os)
