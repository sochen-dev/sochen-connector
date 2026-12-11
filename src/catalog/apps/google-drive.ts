/**
 * Google Drive through the Drive API v3 (https://developers.google.com/workspace/drive/api/reference/rest/v3).
 * Scopes: https://developers.google.com/workspace/drive/api/guides/api-specific-auth
 *
 * Needs the full `drive` scope: finding, reading, copying and moving files the person already has can't be
 * done with the narrower ones. It is a restricted scope: a host that offers this app to the public needs
 * Google's app verification and security assessment. A person using their own OAuth client for their own
 * account does not.
 *
 * Deliberately not offered: sharing and permissions, deleting or emptying the trash, and every setting.
 */
import { z } from "zod";
import { arr, clip, plain, rec, str } from "../../api/shape.js";
import { defineApiTool, type ApiAppInput, type ApiRequest } from "../api.js";
import { driveQuoted, googleAuth, isoDateTime, multipartRelated, seg } from "../api-kit.js";
import { ConnectorError } from "../../types.js";
import { callout, card, file, list, section, stat } from "../../cards/spec.js";
import { count, cutNotice, dateText, dayOf, kindText, sizeText, textBlock } from "../../cards/kit.js";

const DRIVE = "https://www.googleapis.com/auth/drive";
const F = "/drive/v3/files";
const FIELDS = "id,name,mimeType,size,modifiedTime,createdTime,webViewLink,parents,description,trashed,owners(displayName)";
const SHARED = { supportsAllDrives: true } as const;
const FOLDER = "application/vnd.google-apps.folder";

const fileView = (f: unknown) => {
  const v = rec(f) ?? {};
  return {
    id: v.id,
    name: plain(clip(str(v.name) ?? "", 300)),
    type: v.mimeType,
    is_folder: v.mimeType === FOLDER ? true : undefined,
    size: v.size !== undefined ? Number(v.size) : undefined,
    modified: v.modifiedTime,
    created: v.createdTime,
    owner: str(rec(arr(v.owners)[0])?.displayName),
    parents: v.parents,
    link: v.webViewLink,
    description: v.description ? plain(clip(String(v.description), 500)) : undefined,
  };
};

const textLike = (mime: string) => mime.startsWith("text/") || ["application/json", "application/xml", "application/x-yaml", "application/javascript"].includes(mime) || mime.endsWith("+json") || mime.endsWith("+xml");

const fileNode = (f: any) => file({ name: f?.name, kind: [kindText(f?.type), f?.is_folder ? "" : sizeText(f?.size)].filter(Boolean).join(", "), modified: dayOf(f?.modified), link: f?.link });
const TOP = "My Drive (top level)";

export const googleDrive: ApiAppInput = {
  kind: "api",
  id: "google-drive",
  name: "Google Drive",
  description: "Google Drive: find files, read their text, create documents and folders, copy and move files. Never shares or deletes.",
  risk: "act",
  category: "files",
  homepage: "https://drive.google.com",
  baseUrl: "https://www.googleapis.com",
  docs: "https://developers.google.com/workspace/drive/api/reference/rest/v3",
  auth: googleAuth([DRIVE]),
  tools: [
    defineApiTool({
      name: "search_files",
      description: "Find files and folders (not in the trash) by name, by words inside them, by type, folder or date, newest first.",
      risk: "read",
      input: z.object({
        name_contains: z.string().max(200).optional(),
        text_contains: z.string().max(200).optional().describe("Words inside the file's content."),
        mime_type: z.string().max(120).regex(/^[\w.+-]+\/[\w.+-]+$/).optional().describe("e.g. application/vnd.google-apps.document, application/pdf."),
        folder_id: z.string().max(200).optional().describe("Only files directly in this folder."),
        modified_after: isoDateTime.optional(),
        max_results: z.number().int().min(1).max(50).default(20),
        page_token: z.string().max(500).optional(),
      }),
      request: (i) => {
        const q = ["trashed = false", i.name_contains && `name contains ${driveQuoted(i.name_contains)}`, i.text_contains && `fullText contains ${driveQuoted(i.text_contains)}`, i.mime_type && `mimeType = ${driveQuoted(i.mime_type)}`, i.folder_id && `${driveQuoted(i.folder_id)} in parents`, i.modified_after && `modifiedTime > ${driveQuoted(i.modified_after)}`].filter(Boolean).join(" and ");
        return { method: "GET", path: F, query: { q, orderBy: "modifiedTime desc", pageSize: i.max_results, pageToken: i.page_token, fields: `nextPageToken,files(${FIELDS})`, includeItemsFromAllDrives: true, ...SHARED } };
      },
      shape: (b) => ({ files: arr(rec(b)?.files).map(fileView), next_page_token: rec(b)?.nextPageToken }),
      card: (r) => {
        const files = arr(r?.files);
        return card(count(files.length, "file"), [files.length ? list(files.map(fileNode), r?.next_page_token ? "More are available." : undefined) : callout("info", "Nothing found", "No file matches.")]);
      },
    }),
    defineApiTool({
      name: "get_file_info",
      description: "Details of one file or folder: name, type, size, dates, owner, parent folders and link.",
      risk: "read",
      input: z.object({ file_id: z.string().min(1).max(200) }),
      request: (i) => ({ method: "GET", path: `${F}/${seg(i.file_id)}`, query: { fields: FIELDS, ...SHARED } }),
      shape: (b) => fileView(b),
      card: (r) => card(r?.is_folder ? "Folder" : "File", [fileNode(r), r?.owner ? stat("Owner", r.owner) : undefined, r?.modified ? stat("Changed", dateText(r.modified)) : undefined, r?.created ? stat("Created", dateText(r.created)) : undefined, r?.description ? section("Description", [textBlock(r.description)]) : undefined]),
    }),
    defineApiTool({
      name: "read_file_text",
      description: "Read a file as text. Google Docs and Slides come back as plain text, a Sheet as CSV of its first tab, and text files as they are. Long files are cut to max_chars. PDFs, images and other binary files are not readable this way.",
      risk: "read",
      input: z.object({ file_id: z.string().min(1).max(200), max_chars: z.number().int().min(500).max(40_000).default(20_000) }),
      request: (i) => ({ method: "GET", path: `${F}/${seg(i.file_id)}`, query: { fields: "id,name,mimeType,size", ...SHARED } }),
      next: (first, i): ApiRequest => {
        const mime = str(rec(first)?.mimeType) ?? "";
        const name = str(rec(first)?.name) ?? "";
        const carry = { name: plain(clip(name, 300)), type: mime };
        if (mime === FOLDER) throw new ConnectorError("not_a_file", "That is a folder, not a file.");
        if (mime.startsWith("application/vnd.google-apps.")) {
          const target = mime.endsWith(".spreadsheet") ? "text/csv" : mime.endsWith(".document") || mime.endsWith(".presentation") ? "text/plain" : undefined;
          if (!target) throw new ConnectorError("not_text", "That kind of Google file can't be read as text.");
          return { method: "GET", path: `${F}/${seg(i.file_id)}/export`, query: { mimeType: target }, carry };
        }
        if (!textLike(mime)) throw new ConnectorError("not_text", "That file is not a text file.");
        // Only as many bytes as could fill the cap (up to 4 per character).
        return { method: "GET", path: `${F}/${seg(i.file_id)}`, query: { alt: "media", ...SHARED }, headers: { range: `bytes=0-${i.max_chars * 4 - 1}` }, carry };
      },
      shape: (b, { input, carry }) => {
        const text = typeof b === "string" ? b : b === undefined ? "" : JSON.stringify(b);
        return { ...(rec(carry) ?? {}), text: plain(clip(text, input.max_chars)), truncated: text.length > input.max_chars };
      },
      card: (r) => card(r?.name || "File text", [stat("Kind", kindText(r?.type)), textBlock(clip(str(r?.text) ?? "", 4000)), r?.truncated === true || (str(r?.text) ?? "").length > 4000 ? callout("info", "Only the start is shown") : undefined]),
    }),
    defineApiTool({
      name: "create_text_file",
      description: "Create a new file from text, in a folder if you give one. With as_google_doc the text becomes a Google Doc; otherwise it is stored as a plain text file.",
      risk: "act",
      input: z.object({ name: z.string().min(1).max(300), content: z.string().max(200_000), folder_id: z.string().max(200).optional(), as_google_doc: z.boolean().default(false) }),
      request: (i) => ({
        method: "POST",
        path: "/upload/drive/v3/files",
        query: { uploadType: "multipart", fields: FIELDS, ...SHARED },
        raw: multipartRelated({ name: i.name, ...(i.as_google_doc ? { mimeType: "application/vnd.google-apps.document" } : {}), ...(i.folder_id ? { parents: [i.folder_id] } : {}) }, i.content, "text/plain"),
      }),
      summarize: (i) => `Create ${i.as_google_doc ? "a Google Doc" : "a text file"} named "${i.name}" in Drive`,
      shape: (b) => fileView(b),
      preview: (i) => card(i.as_google_doc ? "Create a Google Doc" : "Create a text file", [file({ name: i.name, kind: i.as_google_doc ? "Google Doc" : "Text file" }), stat("In the folder", i.folder_id || TOP), section("What it will say", [i.content ? textBlock(i.content) : callout("info", "It starts empty"), cutNotice(i.content, "text")])]),
    }),
    defineApiTool({
      name: "create_folder",
      description: "Create a folder, inside another folder if you give one.",
      risk: "act",
      input: z.object({ name: z.string().min(1).max(300), parent_folder_id: z.string().max(200).optional() }),
      request: (i) => ({ method: "POST", path: F, query: { fields: FIELDS, ...SHARED }, body: { name: i.name, mimeType: FOLDER, ...(i.parent_folder_id ? { parents: [i.parent_folder_id] } : {}) } }),
      summarize: (i) => `Create a Drive folder named "${i.name}"`,
      shape: (b) => fileView(b),
      preview: (i) => card("Create a folder", [file({ name: i.name, kind: "Folder" }), stat("Inside", i.parent_folder_id || TOP)]),
    }),
    defineApiTool({
      name: "copy_file",
      description: "Make a copy of a file, with a new name and/or in another folder.",
      risk: "act",
      input: z.object({ file_id: z.string().min(1).max(200), new_name: z.string().min(1).max(300).optional(), folder_id: z.string().max(200).optional() }),
      request: (i) => ({ method: "POST", path: `${F}/${seg(i.file_id)}/copy`, query: { fields: FIELDS, ...SHARED }, body: { ...(i.new_name ? { name: i.new_name } : {}), ...(i.folder_id ? { parents: [i.folder_id] } : {}) } }),
      summarize: (i) => `Copy the Drive file ${i.file_id}${i.new_name ? ` as "${i.new_name}"` : ""}`,
      shape: (b) => fileView(b),
      preview: (i) => card("Copy a file", [stat("File to copy", i.file_id), stat("Name of the copy", i.new_name || "Chosen by Drive"), stat("Copy goes into", i.folder_id || "The same folder")]),
    }),
    defineApiTool({
      name: "move_file",
      description: "Move a file or folder to another folder. It leaves the folders it was in.",
      risk: "act",
      input: z.object({ file_id: z.string().min(1).max(200), to_folder_id: z.string().min(1).max(200) }),
      // Looks up where it is now, so those parents can be removed in the same change.
      request: (i) => ({ method: "GET", path: `${F}/${seg(i.file_id)}`, query: { fields: "id,parents", ...SHARED } }),
      next: (first, i) => ({ method: "PATCH", path: `${F}/${seg(i.file_id)}`, query: { addParents: i.to_folder_id, removeParents: arr(rec(first)?.parents).filter((p): p is string => typeof p === "string").join(",") || undefined, fields: FIELDS, ...SHARED }, body: {} }),
      summarize: (i) => `Move the Drive file ${i.file_id} to folder ${i.to_folder_id}`,
      shape: (b) => fileView(b),
      preview: (i) => card("Move a file", [stat("File or folder", i.file_id), stat("Moves into the folder", i.to_folder_id), callout("info", "It leaves the folders it is in now")]),
    }),
  ],
};
