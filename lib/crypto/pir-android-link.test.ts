/** Guards the Android PIR JNI link: libgdot_pir_jni.so must depend on libgdot_pir_ffi.so by name. */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const cmake = fs.readFileSync(
  path.resolve(process.cwd(), "modules/gdot-pir/android/src/main/cpp/CMakeLists.txt"),
  "utf8",
);

describe("gdot-pir Android CMake link", () => {
  it("links the prebuilt ffi library by name, not by absolute path", () => {
    // The prebuilt libgdot_pir_ffi.so has no SONAME. Linking it by path records the build
    // host's absolute path as DT_NEEDED, and the app crashes at startup (dlopen fails).
    expect(cmake).not.toContain("IMPORTED_LOCATION");
    expect(cmake).toContain("target_link_directories(gdot_pir_jni PRIVATE");
    expect(cmake).toContain("jniLibs/");
    expect(cmake).toContain("target_link_libraries(gdot_pir_jni gdot_pir_ffi)");
  });
});
