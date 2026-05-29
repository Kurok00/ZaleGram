import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const REPO_ROOT = path.resolve(__dirname, "../..");
export const CREDENTIALS_DIR = path.join(REPO_ROOT, "credentials");
export const RELAY_STATE_PATH = path.join(REPO_ROOT, "relay-state.json");
export const RELAY_STATE_BACKUP_FILE_NAME = "zalegram-relay-state.json";
export const RELAY_STATE_BACKUP_CAPTION = "ZaleGram relay state backup";

export function credentialsPathOf(userId) {
  return path.join(CREDENTIALS_DIR, `${userId}.json`);
}

export function ensureCredentialsDir() {
  if (!fs.existsSync(CREDENTIALS_DIR)) {
    fs.mkdirSync(CREDENTIALS_DIR, { recursive: true });
  }
}
