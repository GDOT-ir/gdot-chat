/** Routes that must not force the encrypted DB unlock gate. */
export function isPublicRoute(path: string): boolean {
  if (
    path === "/" ||
    path === "/lock" ||
    // Optional biometrics step right after a fresh setup (the database is already unlocked).
    path === "/enable-biometrics" ||
    path === "/login" ||
    path.endsWith("/login") ||
    path.endsWith("/register") ||
    path.endsWith("/set-app-pin") ||
    path.endsWith("/recovery-code") ||
    path.endsWith("/finish-registration") ||
    path.endsWith("/enter-recovery-code") ||
    // Round 4: choosing / adding a server needs no unlocked database (sensitive changes ask for the PIN).
    path === "/servers" ||
    path.startsWith("/server-add") ||
    path.startsWith("/server-detail")
  ) {
    return true;
  }
  return path.includes("(auth)");
}
