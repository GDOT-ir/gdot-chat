#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import {
  cosignOnceFromServer,
  ed25519PublicKeyFromSeed,
  initWitnessKey,
  loadSeedFromFile,
  startCosignatureHttpServer,
} from "./kt-witness.mjs";

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const opts = {};
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = rest[i + 1];
      if (!next || next.startsWith("--")) {
        opts[key] = true;
      } else {
        opts[key] = next;
        i++;
      }
    } else {
      positional.push(a);
    }
  }
  return { cmd, opts, positional };
}

async function main() {
  const { cmd, opts, positional } = parseArgs(process.argv.slice(2));
  if (cmd === "init-key") {
    const defaultPath = path.join(os.homedir(), "gdot-keys", "witness", "gdot-witness.key");
    const keyPath = positional[0] || opts.out || defaultPath;
    const res = initWitnessKey({ keyPath });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (cmd === "pubkey") {
    const keyPath = positional[0] || opts.key;
    if (!keyPath) throw new Error("Usage: cli.mjs pubkey <keyPath>");
    const seed = loadSeedFromFile(keyPath);
    console.log(ed25519PublicKeyFromSeed(seed).toString("base64"));
    return;
  }
  if (cmd === "cosign-once") {
    const res = await cosignOnceFromServer({
      serverUrl: opts.server,
      ktPublicKeyBase64: opts["kt-pubkey"],
      witnessId: opts["witness-id"],
      keyPath: opts.key,
      statePath: opts.state,
      serverId: opts["server-id"] || null,
      push: Boolean(opts.push),
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(2);
    return;
  }
  if (cmd === "run") {
    const intervalSec = Math.max(5, Number(opts.interval || 300));
    if (opts.listen) {
      startCosignatureHttpServer({
        statePath: opts.state,
        port: Number(opts.listen),
        host: opts.host || "127.0.0.1",
      });
    }
    const tick = async () => {
      try {
        const res = await cosignOnceFromServer({
          serverUrl: opts.server,
          ktPublicKeyBase64: opts["kt-pubkey"],
          witnessId: opts["witness-id"],
          keyPath: opts.key,
          statePath: opts.state,
          serverId: opts["server-id"] || null,
          push: Boolean(opts.push),
        });
        console.log(JSON.stringify({ at: new Date().toISOString(), ...res }));
      } catch (err) {
        console.error(JSON.stringify({ at: new Date().toISOString(), error: String(err) }));
      }
    };
    await tick();
    setInterval(tick, intervalSec * 1000);
    return;
  }
  console.error("Usage: cli.mjs <init-key|pubkey|cosign-once|run> [options]");
  process.exit(1);
}

main().catch((err) => {
  console.error(String(err));
  process.exit(1);
});
