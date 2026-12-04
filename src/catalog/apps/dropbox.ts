import type { CatalogAppInput } from "../schema.js";

export const dropbox: CatalogAppInput = {
  id: "dropbox",
  name: "Dropbox",
  url: "https://mcp.dropbox.com/mcp",
  issuer: "https://www.dropbox.com",
  endpointOrigins: ["https://api.dropboxapi.com"],
  description: "Dropbox: search, read and organise files and folders.",
  risk: "act",
  scopes: [
    "account_info.read",
    "file_requests.read",
    "file_requests.write",
    "files.content.read",
    "files.content.write",
    "files.metadata.read",
    "files.metadata.write",
    "sharing.read",
    "sharing.write",
  ],
  homepage: "https://www.dropbox.com",
};
