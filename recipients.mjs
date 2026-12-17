// Shared helpers for the list of people the Oběd is sent to.
//
// KT_SEND_TO in .env is a comma-separated list of the Kalorické tabulky e-mails (or identifiers) of the
// recipients, e.g.  KT_SEND_TO=me@gmail.com, friend@example.com
// Every recipient must already be a connected person of the bot account (the same list you see when
// sharing Oběd by hand).
//
// sent.json keeps, per day, who already got it:  { "2026-10-14": { "me@gmail.com": "<timestamp>" } }
// The old format (a single timestamp string) is read as "everyone on the list already got it".

export function parseRecipients(value) {
  const list = (value ?? "")
    .split(/[,;\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set();
  return list.filter((r) => {
    const key = r.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// When was this day sent to this recipient? (undefined = not yet)
export function sentAt(entry, recipient) {
  if (!entry) return undefined;
  if (typeof entry === "string") return entry; // legacy format: sent to everyone
  const key = Object.keys(entry).find((k) => k.toLowerCase() === recipient.toLowerCase());
  return key ? entry[key] : undefined;
}

export const missingRecipients = (entry, recipients) => recipients.filter((r) => !sentAt(entry, r));

export function markSent(sent, isoDate, recipient, when = new Date().toISOString()) {
  const entry = sent[isoDate];
  // a legacy string entry is kept as is: it already covers everyone currently on the list
  if (typeof entry === "string") return;
  sent[isoDate] = { ...(entry ?? {}), [recipient]: when };
}

// ---- recipients managed from the phone app (the "Recipients" tab) ------------------------------------
// The effective list is KT_SEND_TO (secret) plus a change log kept in recipients.enc.json:
//   [{ "op": "add", "enc": "<RSA-OAEP encrypted e-mail, base64>" }, { "op": "remove", "id": "<recipientId>" }, ...]
// E-mails are encrypted with recipients-public.pem, because the repository is public. Only the private key
// (secret RECIPIENTS_PRIVATE_KEY, used in the cloud run) can read them.
import { createHash, constants, privateDecrypt } from "node:crypto";
import { readFile } from "node:fs/promises";

export const LOG_FILE = "recipients.enc.json";
export const recipientId = (email) => createHash("sha256").update(email.trim().toLowerCase()).digest("hex").slice(0, 10);

export function maskEmail(email) {
  const [name, domain = ""] = email.split("@");
  return `${name.slice(0, 2)}${"*".repeat(Math.max(1, Math.min(name.length - 2, 5)))}@${domain}`;
}

export function decryptEmail(enc, privateKeyPem) {
  const buf = privateDecrypt({ key: privateKeyPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(enc, "base64"));
  return buf.toString("utf8").trim();
}

// replays the log on top of the base list; entries that cannot be decrypted are reported through onError
export function applyLog(base, log, privateKeyPem, onError = () => {}) {
  let list = [...base];
  for (const entry of log) {
    if (entry.op === "add") {
      try {
        const email = decryptEmail(entry.enc, privateKeyPem);
        if (!list.some((r) => r.toLowerCase() === email.toLowerCase())) list.push(email);
      } catch (e) {
        onError(e);
      }
    } else if (entry.op === "remove") {
      list = list.filter((r) => recipientId(r) !== entry.id);
    }
  }
  return list;
}

export async function readLog() {
  return JSON.parse(await readFile(LOG_FILE, "utf8").catch(() => "[]"));
}

// everyone who should get the lunch: KT_SEND_TO plus the changes made in the app
export async function loadRecipients(env = process.env) {
  const base = parseRecipients(env.KT_SEND_TO);
  const log = await readLog();
  if (!log.length) return base;
  if (!env.RECIPIENTS_PRIVATE_KEY) {
    console.warn("recipients: RECIPIENTS_PRIVATE_KEY is not set - the changes made in the app are ignored");
    return base;
  }
  return applyLog(base, log, env.RECIPIENTS_PRIVATE_KEY, (e) => console.warn(`recipients: skipped an unreadable entry (${e.message})`));
}
