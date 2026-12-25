/**
 * DRAFT — Terms of Use for GDOT Chat.
 *
 * Owner / legal counsel MUST review and approve this document before public
 * App Store or Google Play submission.
 */
import { SUPPORT_CONTACT } from "./legal-config";
import type { LegalDocument } from "./types";

export const TERMS_OF_USE: LegalDocument = {
  id: "terms",
  title: "Terms of Use",
  version: "1.0.0",
  effectiveDate: "2026-12-25",
  isDraft: true,
  summary:
    "Key rules for using GDOT Chat, including acceptable use, recovery-code responsibility, independent federated servers, and service disclaimers.",
  sections: [
    {
      id: "acceptance",
      heading: "1. Acceptance of Terms",
      paragraphs: [
        "By creating an account or using GDOT Chat, you agree to these Terms of Use and acknowledge the Privacy Policy. If you do not agree, do not use the app.",
      ],
    },
    {
      id: "acceptable-use",
      heading: "2. Acceptable Use and Zero Tolerance for Abuse",
      paragraphs: [
        "You agree not to use GDOT Chat to violate the law or harm others. GDOT Chat has zero tolerance for abusive, harassing, threatening, sexually exploitative, fraudulent, violent, malware-distributing, spam, or otherwise objectionable content or behavior.",
        "You can block abusive senders directly inside the app. Because messages are end-to-end encrypted, neither app maintainers nor server operators can proactively inspect encrypted message contents.",
      ],
    },
    {
      id: "keys-and-recovery",
      heading: "3. Account Keys, Recovery Code, and App PIN",
      paragraphs: [
        "GDOT Chat accounts are passwordless and secured by cryptographic keys stored on your device together with your app PIN and optional biometrics. When you register, you receive a 24-word recovery code.",
        "You are solely responsible for safeguarding your device, app PIN, backup passphrase, and recovery code. If you lose all linked devices and your recovery code, GDOT Chat cannot reset your account or decrypt your messages or backups.",
      ],
    },
    {
      id: "federated-servers",
      heading: "4. Independent and Federated Servers",
      paragraphs: [
        "GDOT Chat may connect to independent or federated servers operated by third parties. Each server operator controls their own infrastructure, availability, policies, and terms. When a server publishes its own policies, those apply to your use of that server.",
      ],
    },
    {
      id: "no-warranty",
      heading: "5. Disclaimer of Warranties",
      paragraphs: [
        'GDOT Chat is provided "as is" and "as available" without warranties of any kind, express or implied, including merchantability, fitness for a particular purpose, uninterrupted availability, or error-free operation, to the fullest extent permitted by applicable law.',
      ],
    },
    {
      id: "termination",
      heading: "6. Termination and Account Deletion",
      paragraphs: [
        "You may stop using GDOT Chat and permanently delete your account at any time from Settings > Account data. Server operators may suspend or terminate accounts that violate these terms, applicable law, or the operator's server policies.",
      ],
    },
    {
      id: "changes",
      heading: "7. Changes to These Terms",
      paragraphs: [
        "These terms may be updated from time to time. Each revision carries a version number and effective date in the About & Legal screen.",
      ],
    },
    {
      id: "contact",
      heading: "8. Support and Contact",
      paragraphs: [
        "For questions or support, visit " + SUPPORT_CONTACT.label + ": " + SUPPORT_CONTACT.url + ".",
      ],
    },
  ],
};
