import { describe, expect, it } from "vitest";

import { buildSignalUser, type SignalUser, type Wire } from "@/lib/test/signal-user";

/**
 * Regression suite for the libsignal-protocol-typescript trial-decrypt bug
 * (patches/@privacyresearch+libsignal-protocol-typescript+0.0.16.patch): a failed
 * trial decrypt used to mutate a stored session, so crossed / simultaneously
 * initiated sessions ended in permanent "Bad MAC".
 * Every test builds its own users.
 */

async function roundTrip(a: SignalUser, b: SignalUser, tag: string) {
  const m1 = `${tag}-a2b-${crypto.randomUUID()}`;
  expect(await b.receive(a, await a.send(b, m1))).toBe(m1);
  const m2 = `${tag}-b2a-${crypto.randomUUID()}`;
  expect(await a.receive(b, await b.send(a, m2))).toBe(m2);
}

async function manyRounds(a: SignalUser, b: SignalUser, rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await roundTrip(a, b, `r${i}`);
    // bursts in one direction too (several messages without a reply)
    const burst = await Promise.all([1, 2, 3].map((n) => a.send(b, `burst${i}-${n}`)));
    for (const [n, w] of burst.entries()) expect(await b.receive(a, w)).toBe(`burst${i}-${n + 1}`);
  }
}

async function crossedStart() {
  const alice = await buildSignalUser("alice");
  const bob = await buildSignalUser("bob");
  // Both initiate before either has seen the other's first message.
  await alice.initiateTo(bob);
  const a1 = await alice.send(bob, "a1");
  await bob.initiateTo(alice);
  const b1 = await bob.send(alice, "b1");
  expect(a1.messageType).toBe(3);
  expect(b1.messageType).toBe(3);
  return { alice, bob, a1, b1 };
}

describe("simultaneous initiation / crossed messages", () => {
  it("both first messages cross, then many rounds of normal messaging work", async () => {
    const { alice, bob, a1, b1 } = await crossedStart();
    expect(await alice.receive(bob, b1)).toBe("b1");
    expect(await bob.receive(alice, a1)).toBe("a1");
    await manyRounds(alice, bob);
  });

  it("second messages cross as well (both directions, both sessions in play)", async () => {
    const { alice, bob, a1, b1 } = await crossedStart();
    await alice.receive(bob, b1);
    await bob.receive(alice, a1);
    const a2 = await alice.send(bob, "a2");
    const b2 = await bob.send(alice, "b2");
    expect(await alice.receive(bob, b2)).toBe("b2");
    expect(await bob.receive(alice, a2)).toBe("a2");
    const a3 = await alice.send(bob, "a3");
    expect(await bob.receive(alice, a3)).toBe("a3");
    const b3 = await bob.send(alice, "b3");
    expect(await alice.receive(bob, b3)).toBe("b3");
    await manyRounds(alice, bob);
  });

  it("messages arrive in the opposite order they were sent across the two sessions", async () => {
    const { alice, bob, a1, b1 } = await crossedStart();
    const a2 = await alice.send(bob, "a2");
    const a3 = await alice.send(bob, "a3");
    // Bob sees the newest message first, then the first prekey message.
    expect(await bob.receive(alice, a3)).toBe("a3");
    expect(await bob.receive(alice, a1)).toBe("a1");
    expect(await bob.receive(alice, a2)).toBe("a2");
    expect(await alice.receive(bob, b1)).toBe("b1");
    await manyRounds(alice, bob);
  });

  it("a replayed (duplicate) message is rejected without damaging the session", async () => {
    const { alice, bob, a1, b1 } = await crossedStart();
    await alice.receive(bob, b1);
    await bob.receive(alice, a1);
    const a2 = await alice.send(bob, "a2");
    expect(await bob.receive(alice, a2)).toBe("a2");
    await expect(bob.receive(alice, a2)).rejects.toBeTruthy();
    await manyRounds(alice, bob, 3);
  });

  it("a garbage ciphertext (failed trial on every session) never changes stored state", async () => {
    const { alice, bob, a1, b1 } = await crossedStart();
    await alice.receive(bob, b1);
    await bob.receive(alice, a1);
    await roundTrip(alice, bob, "pre");
    const real = await alice.send(bob, "real");
    const forged = { ...real, ciphertext: new Uint8Array(real.ciphertext) };
    forged.ciphertext[forged.ciphertext.length - 3]! ^= 0xff; // break the MAC
    const before = await bob.rawSession(alice);
    expect(before.length).toBeGreaterThan(0);
    await expect(bob.receive(alice, forged)).rejects.toBeTruthy();
    expect(await bob.rawSession(alice)).toBe(before); // nothing persisted by the failed attempt
    expect(await bob.receive(alice, real)).toBe("real");
    await manyRounds(alice, bob, 3);
  });

  it("three devices all initiating to each other at once stay pairwise healthy", async () => {
    const [a, b, c] = await Promise.all(["a", "b", "c"].map((n) => buildSignalUser(n)));
    const users = [a!, b!, c!];
    const wires: { from: SignalUser; to: SignalUser; w: Wire }[] = [];
    for (const from of users) {
      for (const to of users) {
        if (from === to) continue;
        await from.initiateTo(to);
        wires.push({ from, to, w: await from.send(to, `${from.label}->${to.label}`) });
      }
    }
    for (const { from, to, w } of wires) {
      expect(await to.receive(from, w)).toBe(`${from.label}->${to.label}`);
    }
    for (const [x, y] of [[a!, b!], [a!, c!], [b!, c!]] as const) await manyRounds(x, y, 3);
  });
});

describe("randomised interleavings (seeded)", () => {
  // Small deterministic PRNG so a failure is reproducible from the seed in the test name.
  const rng = (seed: number) => () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };

  for (const seed of [1, 7, 42, 1234, 99991]) {
    it(`both sides start at once, random send/deliver order, nothing is ever undecryptable (seed ${seed})`, async () => {
      const rand = rng(seed);
      const alice = await buildSignalUser("alice");
      const bob = await buildSignalUser("bob");
      type Item = { text: string; w: Wire };
      const toBob: Item[] = [];
      const toAlice: Item[] = [];
      let n = 0;
      const sendFrom = async (from: SignalUser, to: SignalUser, q: Item[]) => {
        if (!(await from.engine.hasSession(to.addr))) await from.initiateTo(to);
        const text = `${from.label}-${n++}`;
        q.push({ text, w: await from.send(to, text) });
      };
      const deliver = async (from: SignalUser, to: SignalUser, q: Item[]) => {
        const item = q.shift();
        if (item) expect(await to.receive(from, item.w)).toBe(item.text);
      };
      // Both sides always send first (crossed initiation), then random order.
      await sendFrom(alice, bob, toBob);
      await sendFrom(bob, alice, toAlice);
      for (let i = 0; i < 60; i++) {
        const r = rand();
        if (r < 0.3) await sendFrom(alice, bob, toBob);
        else if (r < 0.6) await sendFrom(bob, alice, toAlice);
        else if (r < 0.8) await deliver(alice, bob, toBob);
        else await deliver(bob, alice, toAlice);
      }
      while (toBob.length || toAlice.length) {
        await deliver(alice, bob, toBob);
        await deliver(bob, alice, toAlice);
      }
      await manyRounds(alice, bob, 3);
    });
  }
});

describe("session reset recovery", () => {
  it("peer lost its session: reset (delete + re-initiate) recovers both directions", async () => {
    const alice = await buildSignalUser("alice");
    const bob = await buildSignalUser("bob");
    await alice.initiateTo(bob);
    await bob.receive(alice, await alice.send(bob, "hello"));
    await roundTrip(alice, bob, "warm");

    // Bob's session record is gone (restore / corruption) → Alice's next message can't be read.
    await bob.resetSessionWith(alice);
    const lost = await alice.send(bob, "lost");
    await expect(bob.receive(alice, lost)).rejects.toBeTruthy();

    // Bob asks for a reset; Alice clears her session (SyncService.handleSessionResetRequested)
    // and re-initiates from a fresh bundle; Bob receives a new PreKey message.
    await alice.resetSessionWith(bob);
    await alice.initiateTo(bob);
    const again = await alice.send(bob, "again");
    expect(again.messageType).toBe(3);
    expect(await bob.receive(alice, again)).toBe("again");
    await manyRounds(alice, bob);
  });

  it("peer keeps a stale session: a fresh PreKey message from the other side replaces it", async () => {
    const alice = await buildSignalUser("alice");
    const bob = await buildSignalUser("bob");
    await alice.initiateTo(bob);
    await bob.receive(alice, await alice.send(bob, "hello"));
    await roundTrip(alice, bob, "warm");

    // Alice resets alone; Bob still holds the old session.
    await alice.resetSessionWith(bob);
    await alice.initiateTo(bob);
    const fresh = await alice.send(bob, "fresh");
    expect(await bob.receive(alice, fresh)).toBe("fresh");
    await manyRounds(alice, bob);
  });

  it("reset while both sides also send crossing messages still converges", async () => {
    const alice = await buildSignalUser("alice");
    const bob = await buildSignalUser("bob");
    await alice.initiateTo(bob);
    await bob.receive(alice, await alice.send(bob, "hello"));
    await roundTrip(alice, bob, "warm");

    await alice.resetSessionWith(bob);
    await bob.resetSessionWith(alice);
    await alice.initiateTo(bob);
    const a1 = await alice.send(bob, "a1");
    await bob.initiateTo(alice);
    const b1 = await bob.send(alice, "b1");
    expect(await alice.receive(bob, b1)).toBe("b1");
    expect(await bob.receive(alice, a1)).toBe("a1");
    await manyRounds(alice, bob);
  });
});
