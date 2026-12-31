set(out "${CMAKE_CURRENT_LIST_DIR}/../../../../.work/blood/abi")
idf_component_register(SRCS "abi.cpp" INCLUDE_DIRS "${out}")
add_prebuilt_library(state_blood "${out}/wall.a")
target_link_libraries(${COMPONENT_LIB} PRIVATE state_blood)
