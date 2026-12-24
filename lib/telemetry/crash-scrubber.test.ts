import { describe, expect, it } from "vitest";

import { scrubCrashReport, scrubCrashText } from "./crash-scrubber";

describe("crash-scrubber", () => {
  it("redacts emails, JWTs, Bearer tokens, UUIDs, IPs, phones, query strings, paths, and secrets", () => {
    const raw = [
      "Auth failed for alice.smith@example.com with Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.sig1234567890",
      "JWT standalone: eyJhbGciOiJFZERTQSJ9.eyJ1c2VyIjoiYm9iIn0.abcdef1234567890",
      "User 550e8400-e29b-41d4-a716-446655440000 from 192.168.1.42 and 2001:0db8:85a3:0000:0000:8a2e:0370:7334",
      "Phone +1 (415) 555-0199 at https://chat.example.com/v1/sync?token=secret123&cursor=9",
      "Hex key 0123456789abcdef0123456789abcdef0123456789abcdef",
      "Base64 key dGhpcy1pcy1hLXZlcnktc2VjcmV0LWtleS1mb3ItdGVzdGluZz0=",
      "at ChatRoomScreen (/Users/artart222/Documents/projects/gdot-chat/app/chat.tsx:42:11)",
      "at SyncWorker (/home/alice/gdot/sync.ts:88:3)",
      "at AndroidStore (/data/user/0/com.gdot.chat/files/db.sqlite:1:1)",
    ].join("\n");

    const scrubbed = scrubCrashText(raw);

    expect(scrubbed).not.toContain("alice.smith@example.com");
    expect(scrubbed).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(scrubbed).not.toContain("eyJhbGciOiJFZERTQSJ9");
    expect(scrubbed).not.toContain("550e8400-e29b-41d4-a716-446655440000");
    expect(scrubbed).not.toContain("192.168.1.42");
    expect(scrubbed).not.toContain("2001:0db8:85a3");
    expect(scrubbed).not.toContain("555-0199");
    expect(scrubbed).not.toContain("token=secret123");
    expect(scrubbed).not.toContain("0123456789abcdef0123456789abcdef");
    expect(scrubbed).not.toContain("dGhpcy1pcy1hLXZlcnktc2VjcmV0LWtleS1mb3ItdGVzdGluZz0=");
    expect(scrubbed).not.toContain("artart222");
    expect(scrubbed).not.toContain("/home/alice");
    expect(scrubbed).not.toContain("com.gdot.chat");

    // Stack frame names, filenames, and line numbers are preserved
    expect(scrubbed).toContain("at ChatRoomScreen (/Users/[REDACTED_USER]/Documents/projects/gdot-chat/app/chat.tsx:42:11)");
    expect(scrubbed).toContain("https://chat.example.com/v1/sync?[REDACTED_QUERY]");
    expect(scrubbed).toContain("[REDACTED_EMAIL]");
    expect(scrubbed).toContain("[REDACTED_UUID]");
    expect(scrubbed).toContain("[REDACTED_IP]");
  });

  it("scrubs all fields of a crash report object", () => {
    const out = scrubCrashReport({
      name: "TypeError",
      message: "Failed for bob@example.com",
      stack: "TypeError: Failed\n  at render (/Users/bob/app.tsx:10:2)",
      componentStack: "in ChatScreen (at /Users/bob/chat.tsx:5)",
    });

    expect(out.name).toBe("TypeError");
    expect(out.message).toBe("Failed for [REDACTED_EMAIL]");
    expect(out.stack).toContain("/Users/[REDACTED_USER]/app.tsx:10:2");
    expect(out.componentStack).toContain("/Users/[REDACTED_USER]/chat.tsx:5");
  });
});

describe("crash-scrubber SEC-18 hardening", () => {
  it("redacts Persian / Arabic / non-ASCII user text from messages and component stacks", () => {
    const persian = "سلام، ساعت ۵ بیا خونه";
    const out = scrubCrashText(`Failed to parse message ${persian}`);
    expect(out).not.toContain("سلام");
    expect(out).not.toContain("خونه");
    expect(out).toContain("Failed to parse message");
    expect(out).toContain("[REDACTED_TEXT]");

    for (const text of ["Привет мир", "你好世界", "שלום עולם", "مرحبا بالعالم", "emoji 😀 party"]) {
      const s = scrubCrashText(`Render failed: ${text}`);
      expect(s, text).not.toContain(text.split(" ")[0] === "emoji" ? "😀" : text.split(" ")[0]);
      expect(s).toContain("Render failed");
    }

    const report = scrubCrashReport({
      name: "Error",
      message: "Group نام گروه failed",
      stack: `Error: Group نام گروه failed\n    at render (/Users/someone/app/chat.tsx:10:2)`,
      componentStack: `\n    in ChatBubble (created by ChatScreen)\n    in GroupHeader علی رضایی`,
    });
    expect(report.message).not.toContain("نام");
    expect(report.stack).not.toContain("گروه");
    expect(report.stack).toContain("at render (/Users/[REDACTED_USER]/app/chat.tsx:10:2)");
    expect(report.componentStack).not.toContain("رضایی");
    expect(report.componentStack).toContain("in ChatBubble (created by ChatScreen)");
  });

  it("redacts quoted and JSON user payloads but keeps quoted code identifiers", () => {
    const quoted = scrubCrashText('Unexpected token in "see you at 5, bring the keys"');
    expect(quoted).not.toContain("bring the keys");
    expect(quoted).toContain('"[REDACTED_TEXT]"');

    const single = scrubCrashText("Parse error near 'Meet me tomorrow'");
    expect(single).not.toContain("Meet me tomorrow");

    const json = scrubCrashText('Decode failed for {"text":"hello bob","chatId":"c1"}');
    expect(json).not.toContain("hello bob");
    expect(json).toContain("[REDACTED_PAYLOAD]");

    const arr = scrubCrashText('Bad list ["first item","second item"]');
    expect(arr).not.toContain("first item");

    const ident = scrubCrashText("Cannot read properties of undefined (reading 'displayName')");
    expect(ident).toBe("Cannot read properties of undefined (reading 'displayName')");
    const ident2 = scrubCrashText('Cannot read property "foo" of null');
    expect(ident2).toBe('Cannot read property "foo" of null');
  });

  it("still redacts classic PII after the new rules", () => {
    const s = scrubCrashText("mail alice@example.com ip 10.0.0.1");
    expect(s).toBe("mail [REDACTED_EMAIL] ip [REDACTED_IP]");
  });
});
