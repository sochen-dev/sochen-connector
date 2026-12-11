/**
 * Builds the card app (app/card-app.js) into one script and writes it to src/cards/app.generated.ts, which
 * is committed: installing or building the package needs neither the bundler nor the renderer.
 *
 *   npm run cards:build          rebuild and write
 *   npm run cards:build -- --check   fail if the committed bundle is not what the sources build to
 *
 * The renderer comes from @openuidev/react-lang (with React). Its parser, @openuidev/lang-core, carries
 * optional usage telemetry that posts to its maker's servers; it is off unless a host opts in and never
 * runs in a browser, but it does not belong in a sandboxed card, so it is cut out here and the build
 * fails unless it is gone. The output is then checked for anything that could reach the network or run
 * text as code. A change in a pinned dependency that brings such a thing back stops the build.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const target = join(root, "src/cards/app.generated.ts");
const fail = (why: string): never => {
  console.error(`cards:build failed: ${why}`);
  process.exit(1);
};

/** The four entry points of lang-core's telemetry. Each becomes a no-op, so the code behind them is dropped as unreachable. */
const TELEMETRY = ["recordSystemPromptGeneration", "prepareParserParseTelemetry", "captureParserParseResult", "captureParserParseException"];
const stripped = new Map<string, number>();
const stripTelemetry: Plugin = {
  name: "strip-telemetry",
  setup(b) {
    b.onLoad({ filter: /[\\/]@openuidev[\\/]lang-core[\\/]dist[\\/].*\.mjs$/ }, (args) => {
      let source = readFileSync(args.path, "utf8");
      for (const name of TELEMETRY) {
        const pattern = new RegExp(`(function ${name}\\([^)]*\\) \\{)`, "g");
        const found = source.match(pattern)?.length ?? 0;
        stripped.set(name, (stripped.get(name) ?? 0) + found);
        source = source.replace(pattern, "$1 return;");
      }
      return { contents: source, loader: "js" };
    });
  },
};

/** The schema library ships error messages in some fifty languages; the card app shows none of them. Only English stays. */
const englishOnly: Plugin = {
  name: "english-only",
  setup(b) {
    b.onLoad({ filter: /[\\/]zod[\\/]v4[\\/]locales[\\/]index\.js$/ }, () => ({ contents: 'export { default as en } from "./en.js";', loader: "js" }));
  },
};

/** Sources that must never set markup from a string. React itself can (it is how it implements a prop this app never uses), so this is checked before bundling, on the renderer and the app. */
const MARKUP = /dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|document\.write|srcdoc/;
for (const file of ["node_modules/@openuidev/react-lang/dist/index.mjs", "node_modules/@openuidev/observability/dist/index.mjs", "app/card-app.js", "src/cards/view.ts"]) {
  if (MARKUP.test(readFileSync(join(root, file), "utf8"))) fail(`${file} sets markup from a string`);
}

const result = await build({
  entryPoints: [join(root, "app/card-app.js")],
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  target: "es2020",
  minify: true,
  charset: "ascii",
  legalComments: "none",
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [stripTelemetry, englishOnly],
  logLevel: "warning",
});
const code = result.outputFiles[0]!.text.trim();
for (const name of TELEMETRY) if (stripped.get(name) !== 1) fail(`expected to cut ${name} exactly once, found it ${stripped.get(name) ?? 0} times: the parser package has changed, review it`);

// ---- what the bundle may not contain ----
const FORBIDDEN: [string, RegExp][] = [
  ["a network call", /\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon|EventSource|importScripts|\bimport\s*\(|navigator\.serviceWorker/],
  ["code from text", /\beval\s*\(|new Function\b|\bFunction\s*\(\s*["'`]/],
  ["telemetry", /cloudfront|posthog|phc_[A-Za-z0-9]{8}|telemetry/i],
  ["a tool call, a chat message or a context update", /tools\/call|ui\/message|ui\/update-model-context|sampling\/createMessage|resources\/read/],
  ["storage", /localStorage|sessionStorage|indexedDB|document\.cookie/],
  ["a node global", /\bprocess\.env\b|\brequire\s*\(/],
  ["something that would end the script tag", /<\/script|<!--/i],
];
for (const [what, pattern] of FORBIDDEN) {
  const hit = pattern.exec(code);
  if (hit) fail(`the bundle contains ${what}: ...${code.slice(Math.max(0, hit.index - 60), hit.index + 80)}...`);
}
/** Addresses that appear as text only: XML namespaces, and links inside error messages. Nothing loads them. */
const INERT = [/^http:\/\/www\.w3\.org\/(1998\/Math\/MathML|1999\/xhtml|1999\/xlink|2000\/svg|2000\/xmlns\/|XML\/1998\/namespace)$/, /^https:\/\/react\.dev\/errors\/$/, /^https:\/\/zod\.dev\/v4\/versioning$/, /^https:\/\/www\.openui\.com\/docs\/openui-lang\/reliability$/, /^https?:\/\/json-schema\.org\/draft[-/][\w/-]+(schema)?#?$/, /^http:\/\/\[\$\{\w+\}\]$/, /^https:\/\/example\.com$/];
const urls = [...new Set(code.match(/\b(?:https?|wss?|ftp):\/\/[^\s"'`\\)<>]+/g) ?? [])];
if (process.argv.includes("--urls")) console.log(urls.join("\n"));
for (const url of urls) {
  if (!INERT.some((ok) => ok.test(url))) fail(`the bundle names an address that is not on the list of inert ones: ${url}`);
}

// ---- notices for what is bundled (all MIT) ----
const bundled = ["react", "react-dom", "scheduler", "@openuidev/react-lang", "@openuidev/lang-core", "@openuidev/observability", "zod"];
const notices = bundled.map((name) => {
  const pkg = JSON.parse(readFileSync(join(root, "node_modules", name, "package.json"), "utf8")) as { version: string; license: string };
  if (pkg.license !== "MIT") fail(`${name} is ${pkg.license}, not MIT: review its terms before bundling it`);
  const copyright = /^.*copyright \(c\).*$/im.exec(readFileSync(join(root, "node_modules", name, "LICENSE"), "utf8"))?.[0]?.trim();
  if (!copyright) fail(`${name} has no copyright line`);
  return `${name} ${pkg.version}: ${copyright}`;
});
const MIT = "Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the \"Software\"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.";
const banner = `/*! sochen-connector card app. Includes, under the MIT license: ${notices.join("; ")}. ${MIT} */`;
const script = `${banner}\n${code}`;
const sha256 = createHash("sha256").update(script, "utf8").digest("base64");

const file = [
  "// Generated by scripts/build-card-app.ts (npm run cards:build) from app/card-app.js. Do not edit.",
  "/** The card app as one script: the renderer, the components and the host handshake. Inlined into the ui:// resource. */",
  `export const CARD_APP_JS = ${JSON.stringify(script)};`,
  "/** base64 SHA-256 of the script, for the resource's own content security policy. */",
  `export const CARD_APP_SHA256 = ${JSON.stringify(sha256)};`,
  "",
].join("\n");

if (process.argv.includes("--check")) {
  const current = (() => {
    try {
      return readFileSync(target, "utf8");
    } catch {
      return "";
    }
  })();
  // A checkout may have turned line ends into CRLF.
  if (current.replace(/\r\n/g, "\n") !== file) fail("src/cards/app.generated.ts is out of date. Run npm run cards:build.");
  console.log(`cards:build: up to date (${(script.length / 1024).toFixed(0)} KiB)`);
} else {
  writeFileSync(target, file);
  console.log(`cards:build: wrote ${(script.length / 1024).toFixed(0)} KiB, sha256-${sha256}`);
}
