import { z } from "zod";
import type { Connector } from "../connector.js";
import type { Principal } from "../types.js";
import type { ApprovalRequest, CallResult, JsonSchema, ToolDescriptor } from "./index.js";

/** `<app>__<tool>` or `connect_<app>` back to the app and tool it names. */
export function parseToolName(name: string): { app: string; tool: string } | undefined {
  if (typeof name !== "string" || name.length > 64) return undefined;
  if (name.startsWith("connect_")) return { app: name.slice("connect_".length), tool: "connect" };
  const at = name.indexOf("__");
  return at > 0 && at < name.length - 2 ? { app: name.slice(0, at), tool: name.slice(at + 2) } : undefined;
}

/** OpenAI function tools. Default is the Chat Completions shape; `responses` gives the flat Responses API shape. */
export function toOpenAITools(tools: readonly ToolDescriptor[], opts: { format?: "chat" | "responses" } = {}) {
  return tools.map((t) =>
    opts.format === "responses"
      ? { type: "function" as const, name: t.name, description: t.description, parameters: t.inputSchema }
      : { type: "function" as const, function: { name: t.name, description: t.description, parameters: t.inputSchema } },
  );
}

/** Anthropic Messages API tools. */
export function toAnthropicTools(tools: readonly ToolDescriptor[]) {
  return tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema as JsonSchema & { type: "object" } }));
}

export interface ToolRunnerOptions {
  /**
   * Asks the person. Called when a call needs approval; return true only if the person (in your own UI)
   * said yes. When it returns true the approval is recorded and the call is repeated once. Leave it out and
   * the runner hands back `needs_approval` for your UI to deal with. The model never sees or controls this.
   */
  readonly confirm?: (request: ApprovalRequest) => boolean | Promise<boolean>;
}

/** Runs the tool calls a model makes, for one person: `run("gmail__find_threads", { query: "..." })`. */
export function createToolRunner(connector: Connector, principal: Principal, options: ToolRunnerOptions = {}) {
  return async (name: string, input: unknown): Promise<CallResult> => {
    const parsed = parseToolName(name);
    if (!parsed) return { status: "error", code: "tool_unknown", message: "That tool does not exist.", retryable: false };
    const first = await connector.call(principal, { ...parsed, input });
    if (first.status !== "needs_approval" || !options.confirm) return first;
    let yes = false;
    try {
      yes = (await options.confirm(first.request)) === true;
    } catch {
      yes = false;
    }
    if (!yes) {
      await connector.declineApproval(principal, first.request.id);
      return { status: "denied", reason: "person_declined" };
    }
    if (!(await connector.approve(principal, first.request.id))) return { status: "denied", reason: "approval_invalid" };
    return connector.call(principal, { ...parsed, input, approval: { id: first.request.id } });
  };
}

/** The marker the Vercel AI SDK uses for a ready-made schema object (`jsonSchema()` in that package). Built here so that package is not a dependency. */
const AI_SCHEMA = Symbol.for("vercel.ai.schema");

/**
 * Tools in the shape the Vercel AI SDK's `tool()` produces (a description, an input schema, an execute
 * function), keyed by `<app>__<tool>`. Plain JSON schema from zod; neither `ai` nor any other SDK is imported.
 *
 *   generateText({ model, tools: await toAiSdkTools(connector, person, { confirm }), ... })
 */
export async function toAiSdkTools(connector: Connector, principal: Principal, options: ToolRunnerOptions & { connect?: boolean } = {}) {
  const run = createToolRunner(connector, principal, options);
  const out: Record<string, { description: string; inputSchema: unknown; execute: (input: unknown) => Promise<CallResult> }> = {};
  for (const t of await connector.tools(principal, { connect: options.connect === true })) {
    out[t.name] = {
      description: t.description,
      inputSchema: {
        [AI_SCHEMA]: true,
        jsonSchema: t.inputSchema,
        // The connector validates again with the tool's own zod schema; this one only has to let the model's arguments through.
        validate: (value: unknown) => (value !== null && typeof value === "object" ? { success: true as const, value } : { success: false as const, error: new Error("Arguments must be an object.") }),
      },
      execute: (input) => run(t.name, input),
    };
  }
  return out;
}

/** The JSON schema of any zod schema, the way tool descriptors carry it (draft-07, no `$schema` key). */
export function jsonSchemaOf(schema: z.ZodType): JsonSchema {
  const json = z.toJSONSchema(schema, { target: "draft-7", io: "input" }) as JsonSchema;
  delete json.$schema;
  return json;
}
