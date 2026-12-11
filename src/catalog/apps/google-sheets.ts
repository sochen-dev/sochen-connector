/**
 * Google Sheets through the Sheets API v4 (https://developers.google.com/workspace/sheets/api/reference/rest).
 * Scopes: https://developers.google.com/workspace/sheets/api/scopes
 *
 * spreadsheets (sensitive) for reading and writing cells, and drive.metadata.readonly (restricted) only for
 * find_spreadsheets, which asks Drive for file names. A host offering this app to the public needs Google's
 * app verification (and, for the restricted scope, a security assessment); a person using their own OAuth
 * client for their own account does not. Without the Drive scope granted, find_spreadsheets is not offered.
 *
 * Values are written as typed text (RAW) so a cell can't carry a formula that fetches data from elsewhere.
 */
import { z } from "zod";
import { arr, clip, plain, rec, str } from "../../api/shape.js";
import { defineApiTool, type ApiAppInput } from "../api.js";
import { driveQuoted, googleAuth, seg } from "../api-kit.js";
import { callout, card, file, list, section, stat, table } from "../../cards/spec.js";
import { count, dayOf, gridTable } from "../../cards/kit.js";

const SHEETS = "https://www.googleapis.com/auth/spreadsheets";
const DRIVE_META = "https://www.googleapis.com/auth/drive.metadata.readonly";
const S = "/v4/spreadsheets";
const MAX_CELLS = 5000;

const id = z.string().min(1).max(200);
const range = z.string().min(1).max(200).describe("A1 notation, e.g. Sheet1!A1:D20 or just Sheet1.");
const cell = z.union([z.string().max(5000), z.number(), z.boolean(), z.null()]);
const rows = z.array(z.array(cell).max(50)).min(1).max(500);

/** Cuts a grid to a number of cells, keeping whole rows. */
function grid(values: unknown) {
  const out: unknown[][] = [];
  let cells = 0;
  let cut = false;
  for (const row of arr(values)) {
    const r = arr(row).map((c) => (typeof c === "string" ? plain(clip(c, 500)) : c));
    if (cells + r.length > MAX_CELLS) {
      cut = true;
      break;
    }
    cells += r.length;
    out.push(r);
  }
  return { rows: out, truncated: cut || undefined };
}

/** The column letters a write fills, from the range's first cell ("Budget!C2:D9" gives C, D, ...). */
function columnLetters(a1: string, n: number): string[] {
  const start = /(?:^|!)\$?([A-Za-z]{1,3})\$?\d*(?::|$)/.exec(a1)?.[1]?.toUpperCase() ?? "A";
  let index = [...start].reduce((v, c) => v * 26 + (c.charCodeAt(0) - 64), 0) - 1;
  const out: string[] = [];
  for (let k = 0; k < n; k += 1, index += 1) {
    let x = index + 1;
    let name = "";
    while (x > 0) {
      name = String.fromCharCode(65 + ((x - 1) % 26)) + name;
      x = Math.floor((x - 1) / 26);
    }
    out.push(name);
  }
  return out;
}
const withLetters = (a1: string, rows: readonly (readonly unknown[])[]) => gridTable([columnLetters(a1, rows.reduce((m, r) => Math.max(m, r.length), 0)), ...rows], { header: true });

/** Whether a range starts at row 1, where a sheet's column titles usually are. */
const startsAtTop = (a1: unknown) => typeof a1 === "string" && (!a1.includes("!") || /![A-Za-z]*1?(:|$)/.test(a1.replace(/\$/g, "")));

export const googleSheets: ApiAppInput = {
  kind: "api",
  id: "google-sheets",
  name: "Google Sheets",
  description: "Google Sheets: find spreadsheets, read ranges, append rows and update cells.",
  risk: "act",
  category: "data",
  homepage: "https://sheets.google.com",
  baseUrl: "https://sheets.googleapis.com",
  extraOrigins: ["https://www.googleapis.com"],
  docs: "https://developers.google.com/workspace/sheets/api/reference/rest",
  auth: googleAuth([SHEETS, DRIVE_META]),
  tools: [
    defineApiTool({
      name: "find_spreadsheets",
      description: "Find the person's spreadsheets by name, most recently changed first. Returns ids to use with the other tools.",
      risk: "read",
      scopes: [DRIVE_META],
      input: z.object({ name_contains: z.string().max(200).optional(), max_results: z.number().int().min(1).max(50).default(20) }),
      request: (i) => ({
        method: "GET",
        origin: "https://www.googleapis.com",
        path: "/drive/v3/files",
        query: { q: ["mimeType = 'application/vnd.google-apps.spreadsheet'", "trashed = false", i.name_contains && `name contains ${driveQuoted(i.name_contains)}`].filter(Boolean).join(" and "), orderBy: "modifiedTime desc", pageSize: i.max_results, fields: "files(id,name,modifiedTime,webViewLink)", supportsAllDrives: true, includeItemsFromAllDrives: true },
      }),
      shape: (b) => ({ spreadsheets: arr(rec(b)?.files).map((f) => ({ id: rec(f)?.id, name: plain(clip(str(rec(f)?.name) ?? "", 300)), modified: rec(f)?.modifiedTime, link: rec(f)?.webViewLink })) }),
      card: (r) => {
        const found = arr(r?.spreadsheets);
        return card(count(found.length, "spreadsheet"), [found.length ? list(found.map((f) => file({ name: f?.name, kind: "Google Sheet", modified: dayOf(f?.modified), link: f?.link }))) : callout("info", "Nothing found")]);
      },
    }),
    defineApiTool({
      name: "get_spreadsheet_info",
      description: "The title of a spreadsheet and its tabs (name, id and size). Use it to learn the tab names before reading.",
      risk: "read",
      scopes: [SHEETS],
      input: z.object({ spreadsheet_id: id }),
      request: (i) => ({ method: "GET", path: `${S}/${seg(i.spreadsheet_id)}`, query: { fields: "properties.title,sheets.properties(sheetId,title,gridProperties(rowCount,columnCount))" } }),
      shape: (b) => ({ title: plain(str(rec(rec(b)?.properties)?.title) ?? ""), tabs: arr(rec(b)?.sheets).map((s) => ({ id: rec(rec(s)?.properties)?.sheetId, name: plain(String(rec(rec(s)?.properties)?.title ?? "")), rows: rec(rec(rec(s)?.properties)?.gridProperties)?.rowCount, columns: rec(rec(rec(s)?.properties)?.gridProperties)?.columnCount })) }),
      card: (r) => card(r?.title || "Spreadsheet", [table(["Tab", "Rows", "Columns"], arr(r?.tabs).map((t) => [t?.name, t?.rows, t?.columns]))]),
    }),
    defineApiTool({
      name: "read_ranges",
      description: "Read the values in one or more ranges. Results are cut to about 5000 cells; ask for a smaller range if you need the rest.",
      risk: "read",
      scopes: [SHEETS],
      input: z.object({ spreadsheet_id: id, ranges: z.array(range).min(1).max(10), as_shown: z.boolean().default(true).describe("true: values as the sheet displays them; false: raw numbers and formulas' results.") }),
      request: (i) => ({ method: "GET", path: `${S}/${seg(i.spreadsheet_id)}/values:batchGet`, query: { ranges: i.ranges, valueRenderOption: i.as_shown ? "FORMATTED_VALUE" : "UNFORMATTED_VALUE", majorDimension: "ROWS" } }),
      shape: (b) => ({ ranges: arr(rec(b)?.valueRanges).map((r) => ({ range: rec(r)?.range, ...grid(rec(r)?.values) })) }),
      card: (r) => {
        const ranges = arr(r?.ranges);
        const one = (x: any) => [arr(x?.rows).length ? gridTable(arr(x.rows), { header: startsAtTop(x?.range) }) : callout("info", "No values here"), x?.truncated ? callout("info", "Cut to about 5000 cells", "Ask for a smaller range to see the rest.") : undefined];
        return ranges.length === 1 ? card(str(ranges[0]?.range) || "Range", one(ranges[0])) : card(count(ranges.length, "range"), ranges.map((x) => section(str(x?.range) || "Range", one(x))));
      },
    }),
    defineApiTool({
      name: "append_rows",
      description: "Add rows after the last row of the data in a range or tab. Values are stored as typed text, so '=SUM(A1:A3)' stays text rather than becoming a formula.",
      risk: "act",
      scopes: [SHEETS],
      input: z.object({ spreadsheet_id: id, range: range.describe("The tab (Sheet1) or a range in it; rows go after its data."), rows }),
      request: (i) => ({ method: "POST", path: `${S}/${seg(i.spreadsheet_id)}/values/${seg(i.range)}:append`, query: { valueInputOption: "RAW", insertDataOption: "INSERT_ROWS" }, body: { majorDimension: "ROWS", values: i.rows } }),
      summarize: (i) => `Add ${i.rows.length} row(s) to ${i.range} in spreadsheet ${i.spreadsheet_id}`,
      shape: (b) => ({ updated_range: rec(rec(b)?.updates)?.updatedRange, rows_added: rec(rec(b)?.updates)?.updatedRows }),
      preview: (i) => card("Add rows to a spreadsheet", [stat("Spreadsheet", i.spreadsheet_id), stat("After the data in", i.range), stat("Rows to add", i.rows.length), withLetters(i.range, i.rows), callout("info", "Stored as text", "A value such as =SUM(A1:A3) stays text. It does not become a formula.")]),
    }),
    defineApiTool({
      name: "update_values",
      description: "Overwrite the cells of a range with the given rows. Values are stored as typed text, never as formulas.",
      risk: "act",
      scopes: [SHEETS],
      input: z.object({ spreadsheet_id: id, range, rows }),
      request: (i) => ({ method: "PUT", path: `${S}/${seg(i.spreadsheet_id)}/values/${seg(i.range)}`, query: { valueInputOption: "RAW" }, body: { range: i.range, majorDimension: "ROWS", values: i.rows } }),
      summarize: (i) => `Overwrite ${i.range} in spreadsheet ${i.spreadsheet_id} with ${i.rows.length} row(s)`,
      shape: (b) => ({ updated_range: rec(b)?.updatedRange, cells_updated: rec(b)?.updatedCells }),
      preview: (i) => card("Overwrite cells in a spreadsheet", [stat("Spreadsheet", i.spreadsheet_id), stat("Cells", i.range), stat("Rows", i.rows.length), withLetters(i.range, i.rows), callout("warning", "What is in these cells now is replaced", "Values are stored as text, never as formulas.")]),
    }),
  ],
};
