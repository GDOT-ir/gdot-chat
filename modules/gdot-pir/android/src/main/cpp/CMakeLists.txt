cmake_minimum_required(VERSION 3.22.1)
project(gdot_pir_jni C)
# Link the prebuilt libgdot_pir_ffi.so by name (-l) instead of by absolute path. The prebuilt
# library has no SONAME, so linking it by path records the build host's absolute path as
# DT_NEEDED and the app crashes at startup on every device (dlopen fails).
add_library(gdot_pir_jni SHARED gdot_pir_jni.c)
target_include_directories(gdot_pir_jni PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/../../../../include")
target_link_directories(gdot_pir_jni PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/../jniLibs/${ANDROID_ABI}")
target_link_libraries(gdot_pir_jni gdot_pir_ffi)

# Link for 16 KB memory pages on every ABI. NDK 27 defaults to 4 KB.
target_link_options(gdot_pir_jni PRIVATE
  "-Wl,-z,max-page-size=16384"
  "-Wl,-z,common-page-size=16384")
