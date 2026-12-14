// Central brand configuration — the single place every customer-facing
// "who is this company" string comes from. A duplicated deployment rebrands
// itself by setting the NEXT_PUBLIC_* env vars below (see TEMPLATE.md);
// defaults are neutral placeholders.
export const BRAND = {
  /** Full company name — sidebar, print footers, AI prompts. */
  companyName: process.env.NEXT_PUBLIC_COMPANY_NAME ?? 'Your Company',
  /** Short mark for the square logo tile and labels (2–4 characters). */
  companyMark: process.env.NEXT_PUBLIC_COMPANY_MARK ?? 'YC',
  /** Contact whose signature block goes on proposals. */
  contactName: process.env.NEXT_PUBLIC_CONTACT_NAME ?? 'Your Name',
  contactEmail: process.env.NEXT_PUBLIC_CONTACT_EMAIL ?? 'you@yourcompany.com',
  /** "City, ST" the company operates from — prints and plan-finder prompts. */
  location: process.env.NEXT_PUBLIC_COMPANY_LOCATION ?? 'Your City, ST',
  /** One-line descriptor used in AI prompts ("a … subcontractor"). */
  descriptor:
    process.env.NEXT_PUBLIC_COMPANY_DESCRIPTOR ??
    'a construction subcontractor',
  /** Region wording for market-rate guidance in estimating prompts. */
  market: process.env.NEXT_PUBLIC_MARKET_REGION ?? 'your region',
};
