import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { ConversationStore } from "@/lib/db/conversation-store";
import { MessageStore } from "@/lib/db/message-store";
import { LATEST_MIGRATION_VERSION, MigrationRunner } from "@/lib/db/migration-runner";
import { normalizeSearchText, sqlNormalizeSearchExpr } from "@/lib/db/search-normalize";
import type { LocalMessage } from "@/lib/db/types";
import { SqliteCliDatabase } from "@/lib/test/sqlite-cli-database";

const hasSqlite = (() => { try { execFileSync("sqlite3", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();

function makeMsg(conversationId: string, plaintext: string, createdAt: number): LocalMessage {
  return {
    id: randomUUID(),
    clientId: randomUUID(),
    conversationId,
    direction: "incoming",
    kind: "text",
    plaintext,
    status: "delivered",
    senderDeviceId: "dev-1",
    senderUserId: "user-1",
    createdAt,
  };
}

describe("FEAT-35 normalizeSearchText unit rules", () => {
  it("folds Arabic yeh/kaf/alef/teh marbuta, strips tashkil/tatweel, maps ZWNJ to space, preserves English", () => {
    expect(normalizeSearchText("كتاب")).toBe("کتاب");
    expect(normalizeSearchText("علي")).toBe("علی");
    expect(normalizeSearchText("كِتَابٌ")).toBe("کتاب");
    expect(normalizeSearchText("كتـــاب")).toBe("کتاب");
    expect(normalizeSearchText("می\u200cروم به کتاب\u200cخانه")).toBe("می روم به کتاب خانه");
    expect(normalizeSearchText("مدرسة أستاذ إسلام آبادی")).toBe("مدرسه استاذ اسلام ابادی");
    expect(normalizeSearchText("Hello كِتَاب React 2026")).toBe("Hello کتاب React 2026");
    expect(sqlNormalizeSearchExpr("plaintext")).toContain("replace(");
  });
});

describe.skipIf(!hasSqlite)("FEAT-35 migration 041 — normalized FTS5 search (real SQLite)", () => {
  const openDbs: SqliteCliDatabase[] = [];
  afterEach(async () => {
    while (openDbs.length > 0) {
      await openDbs.pop()!.close();
    }
  });

  it("rebuilds pre-existing messages without altering raw plaintext and matches Arabic/Persian/tashkil/ZWNJ/English", async () => {
    expect(LATEST_MIGRATION_VERSION).toBeGreaterThanOrEqual(41);
    const db = new SqliteCliDatabase();
    await db.open();
    openDbs.push(db);
    await new MigrationRunner().runMigrations(db, { upTo: 40 });

    const convStore = new ConversationStore(db);
    const msgStore = new MessageStore(db);
    const convId = randomUUID();
    await convStore.upsert({
      id: convId,
      peerUserId: randomUUID(),
      peerUsername: "sara",
      peerDeviceId: "d1",
      lastMessagePreview: "",
      lastMessageAt: 1,
      unreadCount: 0,
    });

    // Seed pre-migration rows with Arabic letters, vowel marks, tatweel, ZWNJ, and mixed English.
    const rawArabicBook = "قرأت كِتَاباً عن البرمجة في تهران";
    const rawPersianBook = "کتاب جدید را خواندم";
    const rawZwnj = "می\u200cروم به کتاب\u200cخانه با Alice";
    const rawTatweel = "ســـلام علـــي";
    const mPreArabic = makeMsg(convId, rawArabicBook, 100);
    const mPrePersian = makeMsg(convId, rawPersianBook, 200);
    await msgStore.insert(mPreArabic);
    await msgStore.insert(mPrePersian);

    // Upgrade to v41+ (rebuilds both FTS indexes from normalized text).
    await new MigrationRunner().runMigrations(db);

    const mZwnj = makeMsg(convId, rawZwnj, 300);
    const mTatweel = makeMsg(convId, rawTatweel, 400);
    await msgStore.insert(mZwnj);
    await msgStore.insert(mTatweel);

    // Raw stored plaintext MUST remain completely unchanged!
    expect((await msgStore.getById(mPreArabic.id))?.plaintext).toBe(rawArabicBook);
    expect((await msgStore.getById(mZwnj.id))?.plaintext).toBe(rawZwnj);
    expect((await msgStore.getById(mTatweel.id))?.plaintext).toBe(rawTatweel);

    // کتاب <-> كتاب (3+ chars -> messages_fts trigram)
    const persianHits = (await msgStore.searchMessages({ query: "کتاب" })).map((m) => m.id);
    expect(persianHits).toEqual([mZwnj.id, mPrePersian.id, mPreArabic.id]);
    const arabicHits = (await msgStore.searchMessages({ query: "كتاب" })).map((m) => m.id);
    expect(arabicHits).toEqual([mZwnj.id, mPrePersian.id, mPreArabic.id]);
    const vowelHits = (await msgStore.searchMessages({ query: "كِتَاب" })).map((m) => m.id);
    expect(vowelHits).toEqual([mZwnj.id, mPrePersian.id, mPreArabic.id]);

    // ZWNJ equivalence: searching with space matches ZWNJ and vice versa.
    expect((await msgStore.searchMessages({ query: "می روم" })).map((m) => m.id)).toEqual([mZwnj.id]);
    expect((await msgStore.searchMessages({ query: "می\u200cروم" })).map((m) => m.id)).toEqual([mZwnj.id]);

    // Mixed English preserved.
    expect((await msgStore.searchMessages({ query: "Alice" })).map((m) => m.id)).toEqual([mZwnj.id]);

    // Tatweel stripped & 1-2 char Arabic/Persian word-prefix search (messages_fts_words).
    expect((await msgStore.searchMessages({ query: "سلام" })).map((m) => m.id)).toEqual([mTatweel.id]);
    expect((await msgStore.searchMessages({ query: "عل" })).map((m) => m.id)).toEqual([mTatweel.id]);
    expect((await msgStore.searchMessages({ query: "کت" })).map((m) => m.id)).toEqual([mZwnj.id, mPrePersian.id, mPreArabic.id]);

    // Both FTS5 tables pass integrity-check cleanly.
    await db.run("INSERT INTO messages_fts(messages_fts) VALUES ('integrity-check')");
    await db.run("INSERT INTO messages_fts_words(messages_fts_words) VALUES ('integrity-check')");

    // Update & delete stay synchronized.
    await msgStore.updatePlaintext(mTatweel.id, "خداحافظ");
    expect(await msgStore.searchMessages({ query: "سلام" })).toEqual([]);
    expect((await msgStore.searchMessages({ query: "خداحافظ" })).map((m) => m.id)).toEqual([mTatweel.id]);
    await msgStore.delete(mTatweel.id);
    expect(await msgStore.searchMessages({ query: "خداحافظ" })).toEqual([]);
  });
});
