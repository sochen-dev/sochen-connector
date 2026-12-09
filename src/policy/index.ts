import { createHash } from "node:crypto";
import type { CatalogApp } from "../catalog/schema.js";
import { type Decision, DECISIONS, type Principal, RISKS, type Risk } from "../types.js";
import { withTimeout } from "../util.js";

/** What an MCP server says about its own tool. A server can lie, so these can only raise risk. */
export interface ToolAnnotations {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly openWorldHint?: boolean;
  readonly idempotentHint?: boolean;
}

export interface PolicyInput {
  readonly principal: Principal;
  readonly app: CatalogApp;
  readonly toolName: string;
  /** From the server's tool listing, when the host has it. */
  readonly annotations?: ToolAnnotations;
  /** sha256 of the tool's name, description and input schema (see `toolFingerprint`), when the host has it. */
  readonly fingerprint?: string;
}

export interface HookInput extends PolicyInput {
  /** The risk the library worked out. */
  readonly risk: Risk;
  /** What the library would do without the hook. */
  readonly baseline: Decision;
}

export interface PolicyHooks {
  /** May make a decision stricter. A looser answer is ignored; a throw, a time-out or nonsense means deny. */
  readonly decide?: (input: HookInput) => Decision | Promise<Decision>;
  /** Time-out for `decide`, ms. Default 2000. */
  readonly decideTimeoutMs?: number;
}

export interface PolicyResult {
  readonly decision: Decision;
  readonly risk: Risk;
}

const riskRank = (r: Risk) => RISKS.indexOf(r);
const decisionRank = (d: Decision) => DECISIONS.indexOf(d);
const maxRisk = (a: Risk, b: Risk): Risk => (riskRank(a) >= riskRank(b) ? a : b);
export const stricter = (a: Decision, b: Decision): Decision => (decisionRank(a) >= decisionRank(b) ? a : b);

/** A stable fingerprint of a tool's definition, for catalog entries that pin one. */
export function toolFingerprint(tool: { name: string; description?: string; inputSchema?: unknown }): string {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(canonical) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, canonical(x)])) : v;
  return createHash("sha256").update(JSON.stringify([tool.name, tool.description ?? "", canonical(tool.inputSchema ?? null)])).digest("hex");
}

/**
 * The risk of one call. Only tools the catalog lists (and, when it pins a fingerprint, that match
 * it) keep their listed risk. Any other tool is at least "act", and at least the app's own risk.
 * Server annotations can raise a "read" to "act", never lower anything.
 */
export function effectiveRisk(input: PolicyInput): Risk {
  const { app, toolName, annotations, fingerprint } = input;
  if (app.kind === "api") {
    // An API app's tools carry their own risk, fixed in the catalog. A name that isn't one of them counts as at least "act".
    const tool = app.tools.find((t) => t.name === toolName);
    return tool ? tool.risk : maxRisk("act", app.risk);
  }
  const entry = Object.hasOwn(app.tools ?? {}, toolName) ? app.tools![toolName] : undefined;
  let risk: Risk;
  if (entry === undefined) risk = maxRisk("act", app.risk);
  else if (typeof entry === "string") risk = entry;
  else risk = fingerprint === entry.sha256 ? entry.risk : maxRisk("act", app.risk);
  if (risk === "read" && (annotations?.destructiveHint === true || annotations?.openWorldHint === true)) risk = "act";
  return risk;
}

/** The decision without any host hook: read allows; act, money and message ask every time. */
export function baselineDecision(risk: Risk): Decision {
  return risk === "read" ? "allow" : "ask";
}

/** The final decision. The hook can only make it stricter, and money and message never go below "ask". */
export async function decide(input: PolicyInput, hooks: PolicyHooks = {}): Promise<PolicyResult> {
  const risk = effectiveRisk(input);
  const baseline = baselineDecision(risk);
  let decision = baseline;
  if (hooks.decide) {
    try {
      const answer = await withTimeout(Promise.resolve(hooks.decide({ ...input, risk, baseline })), hooks.decideTimeoutMs ?? 2000);
      decision = DECISIONS.includes(answer) ? stricter(baseline, answer) : "deny";
    } catch {
      decision = "deny";
    }
  }
  if ((risk === "money" || risk === "message") && decision === "allow") decision = "ask";
  return { decision, risk };
}
