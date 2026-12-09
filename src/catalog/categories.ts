import type { CatalogApp } from "./schema.js";

/**
 * A short grouping for a connectors page. An entry's own `category` wins; apps that were catalogued before
 * categories existed are grouped here, so their files did not have to change.
 */
const BY_ID: Readonly<Record<string, string>> = {
  notion: "notes",
  todoist: "tasks",
  ticktick: "tasks",
  airtable: "data",
  zomato: "food",
  linear: "projects",
  canva: "design",
  dropbox: "files",
  monday: "projects",
  clickup: "projects",
  webflow: "sites",
  wix: "sites",
  paypal: "payments",
  stripe: "payments",
  razorpay: "payments",
  "cloudflare-observability": "developer",
  sentry: "developer",
  vercel: "developer",
  zapier: "automation",
  intercom: "support",
  calendly: "calendar",
  "cal-com": "calendar",
  granola: "meetings",
  netlify: "developer",
  supabase: "developer",
  neon: "developer",
  "hugging-face": "developer",
  "zerodha-kite": "finance",
  atlassian: "projects",
  gamma: "design",
  miro: "design",
  fireflies: "meetings",
  fathom: "meetings",
  ramp: "finance",
  readwise: "notes",
  raindrop: "notes",
  fastmail: "email",
  gitlab: "developer",
  attio: "crm",
  mixpanel: "analytics",
  amplitude: "analytics",
  posthog: "analytics",
  pagerduty: "developer",
  circleci: "developer",
  prisma: "developer",
  context7: "developer",
  deepl: "language",
  cashfree: "payments",
  mercury: "finance",
  lucid: "design",
};

export function categoryOf(app: Pick<CatalogApp, "id" | "category">): string {
  return app.category ?? BY_ID[app.id] ?? "other";
}
