# GDOT-chat Phone-to-Phone Mesh Fallback (Round 8)

> **Not the server mesh.** This page is about **phone-to-phone** delivery between nearby devices with no server. For relaying between GDOT *servers* (D-04 Option A+ S2S mesh relay), see [FEDERATION.md](FEDERATION.md).

When both the internet and your local GDOT-chat server are unreachable, **Phone-to-Phone Mesh Fallback** lets nearby phones exchange end-to-end encrypted text, delivery receipts, and media directly — with **zero Google Play Services** and **no central server**.

## Supported Transports (Automatic Fastest-Link Selection)

GDOT-chat automatically picks the fastest enabled transport available to each discovered peer:

1. **Local Wi-Fi / Hotspot LAN (`lan`)** — Devices on the same Wi-Fi router or connected to a phone's mobile hotspot (including the hotspot host phone itself, even with mobile data turned off). Uses NSD/mDNS + UDP broadcast beacons (across `wlan*`, `ap*`, and `swlan*` interfaces) and direct local TCP sockets. Interoperates across **Android ↔ Android**, **iOS ↔ iOS**, and **Android ↔ iOS**.
2. **Wi-Fi Direct (`wifi_direct`)** — Direct Android-to-Android peer-to-peer Wi-Fi (`WifiP2pManager`) with no router required. *(Android only — Apple does not expose WifiP2p on iOS.)*
3. **Apple MultipeerConnectivity (`multipeer`)** — High-speed **iPhone ↔ iPhone** peer-to-peer Wi-Fi + BLE (`MCSession` with `.required` encryption and 4-byte length-prefixed framing) with no router or hotspot required. *(iOS only.)*
4. **Classic Bluetooth RFCOMM (`classic_bt`)** — High-throughput (~150–250 KB/s) Bluetooth sockets (`InsecureRfcommSocket`, since GDOT-chat already encrypts all payloads end-to-end) for already-paired Android phones. *(Android only — Apple locks Classic Bluetooth RFCOMM behind MFi hardware certification.)*
5. **Bluetooth Low Energy (`ble`)** — Silent, pairing-free discovery and GATT packet exchange (~10–40 KB/s) with automatic MTU fragmentation and IEEE CRC-32 reassembly. Implemented on **both Android (`BluetoothGatt`) and iOS (`CoreBluetooth`)** using identical GATT UUIDs (`8d7b2a90-4c11-4f3b-9e6a-0c8e7f4a2102/2103/2104`) so **Android ↔ iOS** phones interoperate offline with no Wi-Fi or hotspot.

### Platform Support Matrix

| Transport | Android | iOS | Interop | Media Size Limit |
|---|---|---|---|---|
| Local Wi-Fi / Hotspot LAN (`lan`) | Yes | Yes | Android ↔ iOS | Unlimited (64 KiB disk-streamed) |
| Wi-Fi Direct (`wifi_direct`) | Yes | No (Apple limit) | Android ↔ Android | Unlimited |
| MultipeerConnectivity (`multipeer`) | No (Apple-only) | Yes | iOS ↔ iOS | Unlimited |
| Classic Bluetooth RFCOMM (`classic_bt`) | Yes | No (Apple MFi limit) | Android ↔ Android | Unlimited |
| CoreBluetooth / Android BLE (`ble`) | Yes | Yes | Android ↔ iOS | Unlimited |

## Unlimited Resumable Encrypted Media & BLE Speed-Up UX

- **No file size limit** on your own direct media sends and receives.
- Encrypted `.genc` files are streamed directly from/to disk in **64 KiB chunks** with per-chunk and whole-file **SHA-256** verification, and progress is persisted in SQLCipher (`mesh_media_transfers`) so interrupted transfers resume cleanly.
- **BLE Media Speed-Up Popup:** On platforms that support Classic Bluetooth RFCOMM (Android), if you send media while the only active link to a peer is an unpaired BLE connection, GDOT-chat offers **"Pair for faster transfer"** (pairs and upgrades the transfer mid-flight to Classic Bluetooth RFCOMM) or **"Continue over BLE"** (keeps streaming immediately over BLE). On iOS (where Classic BT RFCOMM is blocked by Apple), GDOT-chat automatically uses `lan` or `multipeer` when available or streams directly over BLE with no size cap and no broken pairing prompt.
- **Bounded Relay Storage:** For *other users'* multi-hop forwarded files, Settings includes a configurable **Space for files passed on for others** (`25 MB`, `50 MB` default, `200 MB`, or `Unlimited`). Oldest non-own relayed entries are evicted FIFO; **your own outgoing messages (`is_own = 1`) are never evicted**.

## Privacy, Cryptography & Radio Safety

- **OFF by default:** Mesh is disabled out of the box behind an explicit **radio-visibility warning** in Settings.
- **Only when offline (default):** Radios stay completely off while your server is reachable and only wake up when the server is unreachable (or when **Always on** is chosen).
- **End-to-End Encryption + Rotating Routing Tags:** Inner payloads stay encrypted with existing `libsignal` 1:1 sessions and Group Sender Keys. Each `MeshEnvelope` wraps that ciphertext in an outer **AES-256-GCM** layer and attaches an **8-byte hourly rotating HMAC-SHA256 routing tag** (checked with a 3-hour clock-skew window). Intermediate relay phones cannot tell who sent a packet, who it is for, or what it says.
- **Anti-Spam & Loop Prevention:** Every envelope carries a hashcash Proof-of-Work stamp, a **4-hop limit**, a **24-hour TTL**, a 16-byte deduplication ID (`mesh_seen_envelopes`), and per-peer sliding-window rate limiting.
- **Server-Recovery Deduplication:** Messages delivered over mesh carry `delivery_transport = 'mesh'` (showing a subtle `Mesh` badge in both 1:1 and group chats) and deduplicate cleanly by `clientMessageId` when the server comes back online.

## Testing With Two Android Phones

1. Open **Settings → Nearby offline messaging**, accept the radio-visibility warning, and enable Mesh on both phones.
2. Connect both phones to the same Wi-Fi router (or turn on Mobile Hotspot on Phone A and connect Phone B to it) — or turn on Bluetooth on both phones.
3. Open **Settings → Nearby offline messaging → Nearby messaging details** on both phones and tap **Turn on Bluetooth and Wi-Fi for testing** if your server is currently reachable.
4. Verify peers appear in **Discovered Peers** (with `Hotspot Host` or `Paired BT` badges as applicable) and tap **Ping** to measure transport and latency.
5. For Classic Bluetooth testing between unpaired phones, tap **Make Bluetooth Discoverable (2 min)** on one phone, or trigger a media send over BLE to test the **Pair for faster transfer** prompt.

## Group Safety on Mesh (P2-03)

Group messages delivered over mesh go through the same group tombstone checks as server delivery: messages for a group that was deleted or that you left/were removed from are dropped, so mesh cannot be used to resurrect a closed group.
