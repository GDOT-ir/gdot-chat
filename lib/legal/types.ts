export type LegalSection = {
  /** Stable identifier used by the manifest-to-policy drift guard. */
  id: string;
  heading: string;
  paragraphs: string[];
};

export type LegalDocument = {
  id: "privacy" | "terms";
  title: string;
  version: string;
  /** ISO date YYYY-MM-DD. */
  effectiveDate: string;
  /** True while the bundled draft still awaits owner / legal review. */
  isDraft: boolean;
  summary: string;
  sections: LegalSection[];
};

export type SupportContact = {
  type: "url" | "email";
  label: string;
  url: string;
};

export type OpenSourceLicenseEntry = {
  name: string;
  version: string;
  license: string;
  source: "npm" | "native" | "asset";
  /** Optional short attribution or copyleft notice. */
  notice?: string;
};
