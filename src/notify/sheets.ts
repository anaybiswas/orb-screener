/**
 * Google Sheets logger - appends every signal to a Google Sheet so you can
 * track fakeouts vs bullseyes throughout the day.
 *
 * SETUP (one-time):
 * 1. Go to https://console.cloud.google.com/
 * 2. Create a new project (or select existing)
 * 3. Enable the "Google Sheets API" for that project
 * 4. Create a Service Account (IAM & Admin → Service Accounts → Create Service Account)
 * 5. Download the JSON key file for that service account
 * 6. Create a Google Sheet and SHARE it with the service account email
 *    (look for the "client_email" in the JSON key, e.g.,
 *     my-sa@my-project.iam.gserviceaccount.com) — give it Editor access
 * 7. Put the path to your JSON key in config.json under
 *    alerts.googleSheets.serviceAccountPath
 * 8. Put your Google Sheet ID in config.json under
 *    alerts.googleSheets.sheetId (the long ID in the sheet URL)
 *
 * The logger creates a tab called "Signals" if it doesn't exist and appends
 * one row per signal. Columns include an "outcome" field you can manually
 * update to "Bullseye" or "Fake" as the trade plays out.
 *
 * Uses raw fetch() calls to the Google Sheets API (no googleapis dependency,
 * avoids bundling issues with Node.js built-ins like child_process).
 */

import { readFile } from "node:fs/promises";
import { createSign } from "node:crypto";
import { ROOT } from "../paths.js";

interface SheetSignal {
  timestamp: string;
  symbol: string;
  side: string;
  state: string;
  ltp: number;
  breakoutPct: number | null;
  rvol: number | null;
  score: number;
  conditionsPassed: number;
  totalConditions: number;
  strike: string | null;
  stop: number | null;
  t1: number | null;
  t2: number | null;
  lot: number | null;
  firstSeenAt: string;
}

interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  private_key_id: string;
}

export class GoogleSheetsLogger {
  private sheetsApiBase = "https://sheets.googleapis.com/v4/spreadsheets";
  private accessToken: string | null = null;
  private tokenExpiry = 0;
  private spreadsheetId: string | null = null;
  private initialized = false;
  private initError: string | null = null;

  constructor(
    private readonly serviceAccountPath: string | null,
    private readonly sheetId: string | null,
  ) {}

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    if (!this.serviceAccountPath || !this.sheetId) {
      this.initError = "Google Sheets not configured (missing service account path or sheet ID)";
      return;
    }

    try {
      const keyFile = await readFile(this.serviceAccountPath, "utf8");
      const key = JSON.parse(keyFile) as ServiceAccountKey;
      await this.refreshAccessToken(key);
      await this.ensureSheetExists();
    } catch (err) {
      this.initError = `Google Sheets init failed: ${(err as Error).message}`;
    }
  }

  private async refreshAccessToken(key: ServiceAccountKey): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const payload = {
      iss: key.client_email,
      scope: "https://www.googleapis.com/auth/spreadsheets",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    };

    const header = { alg: "RS256", typ: "JWT" };
    const signingInput =
      base64Url(JSON.stringify(header)) + "." + base64Url(JSON.stringify(payload));
    const signed = createSign("RSA-SHA256").update(signingInput).sign(key.private_key, "base64");
    const jwt = signingInput + "." + base64Url(signed);

    const tokenResp = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: jwt,
      }),
    });

    const tokenJson = await tokenResp.json();
    if (!tokenJson.access_token) {
      throw new Error(`Failed to get access token: ${tokenJson.error_description || tokenJson.error}`);
    }

    this.accessToken = tokenJson.access_token;
    this.tokenExpiry = now + (tokenJson.expires_in || 3600) - 60;
  }

  private async ensureAuthenticated(): Promise<void> {
    if (!this.accessToken || Date.now() / 1000 > this.tokenExpiry) {
      const keyFile = await readFile(this.serviceAccountPath!, "utf8");
      const key = JSON.parse(keyFile) as ServiceAccountKey;
      await this.refreshAccessToken(key);
    }
  }

  private async ensureSheetExists(): Promise<void> {
    if (!this.spreadsheetId) return;

    await this.ensureAuthenticated();

    try {
      const resp = await fetch(`${this.sheetsApiBase}/${this.spreadsheetId}`, {
        headers: { Authorization: `Bearer ${this.accessToken}` },
      });
      const data = await resp.json();
      const signalsSheet = data.sheets?.find((s: any) => s.properties?.title === "Signals");

      if (!signalsSheet) {
        // Create the Signals sheet
        await fetch(`${this.sheetsApiBase}/${this.spreadsheetId}:batchUpdate`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            requests: [{ addSheet: { properties: { title: "Signals" } } }],
          }),
        });

        // Write headers
        await fetch(`${this.sheetsApiBase}/${this.spreadsheetId}/values/Signals!A1:Q1`, {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${this.accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            values: [
              [
                "Timestamp",
                "Symbol",
                "Side",
                "State",
                "LTP",
                "Breakout %",
                "RVOL",
                "Score",
                "Conditions Passed",
                "Total Conditions",
                "Strike",
                "Option Type",
                "Stop",
                "T1",
                "T2",
                "Lot",
                "Outcome",
                "Notes",
              ],
            ],
          }),
        });
      }
    } catch (err) {
      this.initError = `Google Sheets sheet setup failed: ${(err as Error).message}`;
    }
  }

  async log(signal: SheetSignal): Promise<void> {
    await this.ensureInitialized();
    if (!this.spreadsheetId || this.initError) {
      // Silently skip if not configured - don't crash the screener
      return;
    }

    await this.ensureAuthenticated();

    try {
      await fetch(`${this.sheetsApiBase}/${this.spreadsheetId}/values/Signals!A:Q:append`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          values: [
            [
              signal.timestamp,
              signal.symbol,
              signal.side,
              signal.state,
              signal.ltp,
              signal.breakoutPct === null ? "" : signal.breakoutPct.toFixed(2),
              signal.rvol === null ? "" : signal.rvol.toFixed(2),
              signal.score.toFixed(1),
              signal.conditionsPassed,
              signal.totalConditions,
              signal.strike ?? "",
              signal.stop ?? "",
              signal.t1 ?? "",
              signal.t2 ?? "",
              signal.lot ?? "",
              "", // Outcome - manually update: Bullseye / Fake / Pending
              "", // Notes
            ],
          ],
        }),
      });
    } catch (err) {
      console.error(`[orb] Google Sheets log failed: ${(err as Error).message}`);
    }
  }

  get initErrorMessage(): string | null {
    return this.initError;
  }
}

/** Base64 URL encode without padding. */
function base64Url(input: string): string {
  return Buffer.from(input, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
