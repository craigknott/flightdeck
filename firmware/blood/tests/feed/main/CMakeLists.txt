set(root "${CMAKE_CURRENT_LIST_DIR}/../../../..")
set(src "${root}/wall/src")
set(out "${root}/.work/blood/feed")
idf_component_register(SRCS "main.cpp" "../compare.cpp" "../stock.cpp"
    "../../../bindings/crypto.cpp" "../../../bindings/traps.cpp"
    "${src}/feed.cpp" "${src}/card.cpp" "${src}/film.cpp" "${root}/test/sha256.cpp"
    INCLUDE_DIRS "${src}" "${out}" WHOLE_ARCHIVE)
add_prebuilt_library(feed_blood "${out}/wall.a")
target_link_libraries(${COMPONENT_LIB} PRIVATE feed_blood)
target_compile_options(${COMPONENT_LIB} PRIVATE -Os)
