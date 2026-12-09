import { airtable } from "./apps/airtable.js";
import { amplitude } from "./apps/amplitude.js";
import { atlassian } from "./apps/atlassian.js";
import { attio } from "./apps/attio.js";
import { calCom } from "./apps/cal-com.js";
import { calendly } from "./apps/calendly.js";
import { canva } from "./apps/canva.js";
import { cashfree } from "./apps/cashfree.js";
import { circleci } from "./apps/circleci.js";
import { clickup } from "./apps/clickup.js";
import { cloudflareObservability } from "./apps/cloudflare-observability.js";
import { context7 } from "./apps/context7.js";
import { deepl } from "./apps/deepl.js";
import { dropbox } from "./apps/dropbox.js";
import { fastmail } from "./apps/fastmail.js";
import { fathom } from "./apps/fathom.js";
import { fireflies } from "./apps/fireflies.js";
import { gamma } from "./apps/gamma.js";
import { gitlab } from "./apps/gitlab.js";
import { granola } from "./apps/granola.js";
import { huggingFace } from "./apps/hugging-face.js";
import { intercom } from "./apps/intercom.js";
import { linear } from "./apps/linear.js";
import { lucid } from "./apps/lucid.js";
import { mercury } from "./apps/mercury.js";
import { miro } from "./apps/miro.js";
import { mixpanel } from "./apps/mixpanel.js";
import { monday } from "./apps/monday.js";
import { neon } from "./apps/neon.js";
import { netlify } from "./apps/netlify.js";
import { notion } from "./apps/notion.js";
import { pagerduty } from "./apps/pagerduty.js";
import { paypal } from "./apps/paypal.js";
import { posthog } from "./apps/posthog.js";
import { prisma } from "./apps/prisma.js";
import { raindrop } from "./apps/raindrop.js";
import { ramp } from "./apps/ramp.js";
import { razorpay } from "./apps/razorpay.js";
import { readwise } from "./apps/readwise.js";
import { sentry } from "./apps/sentry.js";
import { stripe } from "./apps/stripe.js";
import { supabase } from "./apps/supabase.js";
import { ticktick } from "./apps/ticktick.js";
import { todoist } from "./apps/todoist.js";
import { vercel } from "./apps/vercel.js";
import { webflow } from "./apps/webflow.js";
import { wix } from "./apps/wix.js";
import { zapier } from "./apps/zapier.js";
import { zerodhaKite } from "./apps/zerodha-kite.js";
import { zomato } from "./apps/zomato.js";
import { gmail } from "./apps/gmail.js";
import { googleCalendar } from "./apps/google-calendar.js";
import { googleDrive } from "./apps/google-drive.js";
import { googleSheets } from "./apps/google-sheets.js";
import { outlook } from "./apps/outlook.js";
import { slack } from "./apps/slack.js";
import { loadCatalog } from "./load.js";

export { loadCatalog } from "./load.js";
export type { CatalogApp, CatalogAppInput, McpApp, ToolEntry } from "./schema.js";
export type { AnyCatalogInput } from "./load.js";
export { defineApiTool } from "./api.js";
export type { ApiApp, ApiAppInput, ApiAuth, ApiKeyAuth, ApiRequest, ApiTool, OAuth2Auth, ShapeContext } from "./api.js";
export { catalogAppSchema, createCatalogSchema } from "./schema.js";

/** The apps this release ships. Only code review of this directory changes it: neither users nor the model can add apps. */
export const builtinCatalog = loadCatalog([
  notion,
  todoist,
  ticktick,
  airtable,
  zomato,
  linear,
  canva,
  dropbox,
  monday,
  clickup,
  webflow,
  wix,
  paypal,
  stripe,
  razorpay,
  cloudflareObservability,
  sentry,
  vercel,
  zapier,
  intercom,
  calendly,
  calCom,
  granola,
  netlify,
  supabase,
  neon,
  huggingFace,
  zerodhaKite,
  atlassian,
  gamma,
  miro,
  fireflies,
  fathom,
  ramp,
  readwise,
  raindrop,
  fastmail,
  gitlab,
  attio,
  mixpanel,
  amplitude,
  posthog,
  pagerduty,
  circleci,
  prisma,
  context7,
  deepl,
  cashfree,
  mercury,
  lucid,
  gmail,
  googleCalendar,
  googleDrive,
  googleSheets,
  outlook,
  slack,
]);
