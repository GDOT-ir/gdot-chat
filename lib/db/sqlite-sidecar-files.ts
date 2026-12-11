import type { SqliteSidecarRemover } from "./sqlite-sidecar-paths";

/** Web / Node (tests): there are no on-device SQLite side files to remove. */
export const removeSqliteSidecarFiles: SqliteSidecarRemover = async () => 0;
