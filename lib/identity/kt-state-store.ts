/**
 * Persisted key-transparency head (migration 015 `kt_heads`). Only the newest trusted head is
 * needed: the next head must be a consistent extension of it. Older rows are pruned on save.
 */
import type { IDatabase } from "@/lib/db/database-types";

import type { KtHead } from "./kt";
import type { KtStateStore } from "./kt-verifier";

type Row = { tree_size: number; root: Uint8Array; issued_at: number; sig: Uint8Array };

export class SqlKtStateStore implements KtStateStore {
  constructor(private readonly db: IDatabase) {}

  async load(): Promise<KtHead | null> {
    const r = await this.db.getFirst<Row>(
      `SELECT tree_size, root, issued_at, sig FROM kt_heads ORDER BY tree_size DESC, issued_at DESC LIMIT 1`,
    );
    return r
      ? { treeSize: r.tree_size, root: new Uint8Array(r.root), issuedAt: r.issued_at, signature: new Uint8Array(r.sig) }
      : null;
  }

  async save(head: KtHead): Promise<void> {
    await this.db.withTransaction(async () => {
      await this.db.run(`INSERT OR REPLACE INTO kt_heads (tree_size, root, issued_at, sig) VALUES (?, ?, ?, ?)`, [
        head.treeSize,
        head.root,
        head.issuedAt,
        head.signature,
      ]);
      await this.db.run(`DELETE FROM kt_heads WHERE tree_size <> ?`, [head.treeSize]);
    });
  }
}
