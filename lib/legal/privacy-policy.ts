/**
 * DRAFT — Privacy Policy for GDOT Chat.
 *
 * Written strictly from the app's and server's actual code paths
 * (FEAT-24 privacy manifest, AccountExportDto, retention workers, backup crypto,
 * sealed sender, and crash telemetry scrubber).
 *
 * Owner / legal counsel MUST review and approve this document before public
 * App Store or Google Play submission.
 */
import { SUPPORT_CONTACT } from "./legal-config";
import type { LegalDocument } from "./types";

export const PRIVACY_POLICY: LegalDocument = {
  id: "privacy",
  title: "Privacy Policy",
  version: "1.0.0",
  effectiveDate: "2026-12-25",
  isDraft: true,
  summary:
    "GDOT Chat uses end-to-end encryption so servers cannot read your messages or attachments. This policy summarizes what metadata your chosen server handles, how long it is kept, and your rights.",
  sections: [
    {
      id: "data-collected",
      heading: "1. Data Handled by the App and Server",
      paragraphs: [
        "Account and User ID: When you register on a server, that server stores your user ID, chosen username, account creation timestamp, device-list version, and whether master identity and signing keys are registered.",
        "Device ID and Public Keys: Each linked device is assigned a device ID and stores its display name, Signal registration ID, public identity key, device signing key, hardware-key level, activation state, timestamps, app version, and Signal public pre-keys (signed, one-time, and Kyber pre-keys). Private keys stay on your device.",
        "Push Tokens (Optional): Push notifications are disabled by default on servers (FCM and APNs disabled unless configured by the server operator). If push is enabled on your server and you register a device, the server stores your push token, platform, and update timestamp solely to wake your device for new encrypted messages.",
        "Crash Reports (Opt-In, Unlinked): Crash telemetry is off by default. If you turn it on and configure a self-hosted GlitchTip HTTPS endpoint (DSN), crash data is scrubbed on-device to remove emails, tokens, UUIDs, IP addresses, phone numbers, URL queries, user paths, long secret strings, quoted payloads, and non-ASCII text runs. Crash reports are stored locally encrypted with AES-256-GCM and are not linked to your user ID or account identity.",
        "Profile Photos: If you add a profile photo, the app encrypts it on your phone before uploading it. Your server stores the encrypted photo, your user ID, the device that uploaded it, the size, and a fingerprint (hash) of a download token. The key that opens the photo is sent only to the people allowed by your \"Who can see my profile\" setting, inside end-to-end encrypted messages. By default that is people you chat with and people in your groups. You can choose nobody, only people you chat with, or also people who sent you a message request. Sharing your display name is off unless you turn it on. The server cannot read the photo, but it knows that your account has one.",
        "Online Status: Private online status is set to \"Nobody\" by default, which means you do not share your status and you also do not see other people's online status. If you share it with contacts, your phone stores a small encrypted status record on the server. Contacts who received your status key look it up with private information retrieval (PIR), so the server does not learn which contact a lookup is for. Status requests still use your signed-in session, and the server still sees the IP address of the phone making the request.",
      ],
    },
    {
      id: "e2ee-and-sealed-sender",
      heading: "2. End-to-End Encryption and Sealed Sender",
      paragraphs: [
        "Messages and media attachments are end-to-end encrypted on your device using the Signal protocol (libsignal) before leaving your phone. Your server relays ciphertext and cannot read message contents or attachment plaintexts.",
        "When a server enables Sealed Sender, GDOT Chat wraps messages using short-lived sender certificates, delivery access keys, and 1 KiB (1024-byte) padding buckets so the server does not see who sent the message on delivery. Sealed Sender only hides sender identity to the extent supported and enabled by the server you use; otherwise, routing metadata (recipient, sender, timestamps, device states, and encrypted payload sizes) is visible to that server for delivery.",
        "Message Padding: Messages in 1:1 and group chats are padded to 1 KiB (1024-byte) blocks before they are encrypted. This hides the exact length of a message, but not that a message was sent or when.",
        "Anonymous Downloads: Encrypted attachment pieces and profile photos can be downloaded with a download token instead of your account login. The token travels inside the end-to-end encrypted message or profile update, so the download request itself does not carry your login. The server still sees the IP address and which file was requested. Before downloading an attachment from your own server, the app also checks the attachment details while signed in, so that check can still be linked to your account.",
        "IP Addresses: The server still sees the IP address of devices that connect to it. GDOT Chat does not include Tor. Hiding IP addresses, and hiding who talks to whom, is a long-term goal and is not a current guarantee. Privacy Pass is not implemented; it is only possible future work.",
      ],
    },
    {
      id: "retention-and-deletion",
      heading: "3. Retention, Automatic Purging, and Account Deletion",
      paragraphs: [
        "Expired Authentication State: By default, servers retain expired refresh tokens for 7 days past expiry (minimum 1 day) to support theft and reuse detection, and retain expired device-link sessions for 24 hours past expiry (minimum 1 hour). A background worker purges expired rows hourly in batches of 1,000.",
        "Relayed Envelopes and Attachments: By default, undelivered message envelopes expire after 7 days and encrypted attachment blobs expire after 7 days, with hourly background purge workers removing expired records. Temporary history-transfer blobs are swept every 15 minutes after expiry.",
        "Account Deletion: You can permanently delete your account from Settings > Account data. Deletion requires typing your username and proving control of an active device key with a single-use challenge. The server deletes or scrubs your account records, queues stored encrypted object deletions in a durable outbox processed every minute with retries, and the app wipes local encrypted data.",
      ],
    },
    {
      id: "local-backups",
      heading: "4. Local Encrypted Backups",
      paragraphs: [
        "Chat backups (.gdotbackup files) are created locally on your device and protected using Argon2id key derivation, HKDF-SHA256 subkeys, and AES-256-GCM authenticated chunk encryption. GDOT Chat does not upload your backup files to a cloud service; you control where they are stored and kept.",
      ],
    },
    {
      id: "federation",
      heading: "5. Federation and Independent Servers",
      paragraphs: [
        "GDOT Chat supports connecting to independent servers. When a server enables federation and you message someone on another server, encrypted messages and necessary routing metadata pass through that remote server.",
        "Each server operator is independently responsible for the data stored on and processed by their server. When a server publishes its own privacy policy, terms, or operator contact, GDOT Chat displays those links when you add the server and in its server details.",
      ],
    },
    {
      id: "no-tracking",
      heading: "6. No Tracking or Advertising",
      paragraphs: [
        "GDOT Chat does not track you across other apps or websites, uses no third-party advertising SDKs, and declares no tracking domains.",
      ],
    },
    {
      id: "children",
      heading: "7. Children's Privacy",
      paragraphs: [
        "GDOT Chat is not directed to children under 13 (or the minimum age required in your jurisdiction). Do not create an account if you do not meet the minimum age required by applicable law.",
      ],
    },
    {
      id: "your-rights",
      heading: "8. Your Rights and Controls",
      paragraphs: [
        "Data Export: From Settings > Account data, you can export a machine-readable JSON bundle of the server-side metadata associated with your account, devices, device lists, group memberships, pending envelope count, history-transfer blobs, and attachments.",
        "Account Deletion and Controls: You can permanently delete your account, block unwanted senders, toggle read receipts, opt in or out of crash reporting, and remove any server profile and its local data directly in the app.",
        "Keyboard Learning: The \"Keyboard learning and autocorrect\" setting is on by default. If you turn it off, the app turns off autocorrect, spell check, and autofill for the message box, chat search, the group name, device names, and profile fields, and asks the Android keyboard not to learn from what you type there. This choice is stored on your phone.",
      ],
    },
    {
      id: "support-contact",
      heading: "9. Support and Contact",
      paragraphs: [
        "For privacy questions or app support, visit " + SUPPORT_CONTACT.label + ": " + SUPPORT_CONTACT.url + ".",
        "For requests concerning data held by a specific third-party or federated server, contact that server's operator using the details published in that server's details screen.",
      ],
    },
    {
      id: "changes",
      heading: "10. Changes to This Policy",
      paragraphs: [
        "We version this policy and update its effective date when material changes are made. Updated copies will be bundled with future app releases and, when published online, linked from the About & Legal screen.",
        "This policy is bundled in English only. The app around it can be shown in other languages, but the policy text itself is not translated.",
      ],
    },
  ],
};
