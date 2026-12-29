cmake_minimum_required(VERSION 3.13)
project(gdot_argon2id C)

set(CMAKE_C_STANDARD 99)
set(CMAKE_C_STANDARD_REQUIRED ON)

set(GDOT_COMMON_DIR ${CMAKE_CURRENT_SOURCE_DIR}/../../../../common)

add_library(gdot_argon2id SHARED
  gdot_argon2id_jni.c
  ${GDOT_COMMON_DIR}/gdot_argon2id.c
)
target_include_directories(gdot_argon2id PRIVATE ${GDOT_COMMON_DIR})
# Always optimize: an unoptimized debug build would be slow enough to trip the 1.6 s KDF fallback.
target_compile_options(gdot_argon2id PRIVATE -O3 -Wall -Wextra -fvisibility=hidden -fstack-protector-strong)
target_link_options(gdot_argon2id PRIVATE -Wl,-z,max-page-size=16384)
