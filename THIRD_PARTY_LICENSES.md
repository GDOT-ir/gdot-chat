# Third-Party Licenses (Cryptography & Native Dependencies)

## Signal `libsignal` (v0.109.3)

- **Packages:**
  - `org.signal:libsignal-android:0.109.3` (Android AAR)
  - `org.signal:libsignal-client:0.109.3` (JVM JAR)
  - `@signalapp/libsignal-client@0.109.3` (Node.js dev/test dependency)
  - `LibSignalClient` (iOS Swift package)
- **Upstream:** https://github.com/signalapp/libsignal
- **License:** **AGPL-3.0-only** (GNU Affero General Public License v3.0 only)
- **Notice:** GDOT-chat links against official Signal `libsignal` for 1:1 PQXDH/Double Ratchet, Group Sender Keys, and Sealed Sender. Distribution of compiled applications or network services incorporating `libsignal` is subject to the terms of AGPL-3.0-only.

## Legacy TypeScript Signal Protocol Library (Dev/Test Only)

- **Package:** `@privacyresearch/libsignal-protocol-typescript` (`devDependencies` only; excluded from production bundles)
- **License:** **GPL-3.0-only**
- **Notice:** Retained temporarily in `devDependencies` during Round 7 solely for legacy compatibility test vectors; scheduled for full removal prior to Round 8 pentest freeze.

## Private Online Status (PIR)

- **Component:** the Rust PIR sidecar and native client in `pir/` (`pir/Cargo.toml`, license Apache-2.0).
- **Dependency:** `inspire` 0.2.0 (MIT OR Apache-2.0).

## Generated License List

The in-app open-source license list is generated from production dependencies and native declarations:

```bash
node scripts/generate-licenses.mjs          # write lib/legal/licenses.json
node scripts/generate-licenses.mjs --check  # fail if the list is stale
```
