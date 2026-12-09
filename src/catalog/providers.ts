/**
 * What a person needs to set up their own OAuth client with a provider: shown on the connector's own page.
 * Our own words, from the providers' public documentation.
 */
export interface ProviderHelp {
  readonly name: string;
  /** Where the person registers an app. */
  readonly consoleUrl: string;
  /** Numbered steps. `{redirect}` stands for the address to paste, shown right above them. */
  readonly steps: readonly string[];
  /** A caution worth reading before starting. */
  readonly note?: string;
}

export const PROVIDER_HELP: Readonly<Record<string, ProviderHelp>> = {
  google: {
    name: "Google",
    consoleUrl: "https://console.cloud.google.com/",
    steps: [
      "Open the Google Cloud console and create a project (or pick one of your own).",
      "Under APIs & Services, enable the APIs you want to use here: Gmail API, Google Calendar API, Google Drive API and Google Sheets API.",
      "Open the OAuth consent screen (Google Auth platform). Choose User type External, leave the publishing status on Testing, and add your own Google address under Test users.",
      "Under Credentials, create an OAuth client ID of type Web application. In Authorized redirect URIs, paste the redirect address shown above, exactly.",
      "Copy the client ID and client secret into the form below and save.",
    ],
    note: "Because the app is your own and you are its test user, Google does not need to verify it. While the publishing status is Testing, Google ends each sign-in after 7 days and you connect again; moving the status to In production (unverified, for you alone) avoids that and shows a warning screen you can click through.",
  },
  microsoft: {
    name: "Microsoft",
    consoleUrl: "https://entra.microsoft.com/",
    steps: [
      "Open the Microsoft Entra admin center, then App registrations, and choose New registration.",
      "Name it anything. For supported account types choose Accounts in any organizational directory and personal Microsoft accounts.",
      "Set the redirect URI platform to Web and paste the redirect address shown above, exactly.",
      "Under API permissions add these delegated Microsoft Graph permissions: the ones listed below, plus offline_access.",
      "Under Certificates & secrets create a new client secret and copy its Value (not the Secret ID).",
      "Copy the Application (client) ID and the secret value into the form below and save.",
    ],
    note: "A work or school account may need an administrator to allow the app. A personal Microsoft account needs nothing more.",
  },
  slack: {
    name: "Slack",
    consoleUrl: "https://api.slack.com/apps",
    steps: [
      "Open your Slack apps page and choose Create New App, then From scratch, and pick your workspace.",
      "Under OAuth & Permissions, add the redirect address shown above to Redirect URLs.",
      "Under User Token Scopes (not Bot Token Scopes) add the scopes listed below.",
      "Under Basic Information, copy the Client ID and Client Secret into the form below and save.",
      "Connect from the connectors list: signing in installs your app to your own account.",
    ],
    note: "The app is yours, so no Slack review is needed. Some workspaces only let administrators approve apps.",
  },
};
