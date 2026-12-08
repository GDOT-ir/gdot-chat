/* global Buffer */
// Verifies the VECTOR lines printed by the Swift smoke test with @noble/curves (the verifier
// the app uses for DSK signatures): proves the SE's r||s format is what TS expects.
const { p256 } = require("@noble/curves/nist.js");
const lines = require("node:fs").readFileSync(0, "utf8").split("\n").filter((l) => l.startsWith("VECTOR "));
if (lines.length === 0) { console.log("FAIL: no vectors"); process.exit(1); }
for (const l of lines) {
  const [, level, pub, msg, sig] = l.split(" ");
  const ok = p256.verify(Buffer.from(sig, "hex"), Buffer.from(msg, "hex"), Buffer.from(pub, "hex"), { prehash: true, lowS: false, format: "compact" });
  console.log(`${ok ? "ok  " : "FAIL"} noble verifies ${level} signature`);
  if (!ok) process.exit(1);
}
