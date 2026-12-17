// Manages the people the Oběd is sent to, for the "Recipients" tab of the phone app.
//
//   node recipients-cli.mjs keygen [--set-secret]   once: makes recipients-public.pem (committed) and the private
//                                                   key; --set-secret stores it as the secret RECIPIENTS_PRIVATE_KEY
//   node recipients-cli.mjs process [--check]       cloud run: applies the requests the app uploaded to
//                                                   recipients/requests/, then (with --check, or when something
//                                                   changed) logs in as the bot and publishes who is connected
//   node recipients-cli.mjs list                    prints the effective list (needs RECIPIENTS_PRIVATE_KEY)
//
// A request file is one of  { "op": "add", "enc": "<base64 RSA-OAEP of the e-mail>" },
// { "op": "remove", "id": "<recipientId>" } or { "op": "check" }. See recipients.mjs for the log format.
import { createHash, generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { LOG_FILE, applyLog, decryptEmail, loadRecipients, markSent, maskEmail, parseRecipients, readLog, recipientId } from "./recipients.mjs";

try {
  process.loadEnvFile(".env");
} catch {
  // .env is optional
}

const REQUESTS_DIR = "recipients/requests";
const PUBLIC_KEY = "recipients-public.pem";
const BASE = "https://www.kaloricketabulky.cz";
const args = process.argv.slice(2);
const command = args[0];
const writeJson = (file, value) => writeFile(file, JSON.stringify(value, null, 2) + "\n", "utf8");

// ---- keygen --------------------------------------------------------------------------------------
async function keygen() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const publicPem = publicKey.export({ type: "spki", format: "pem" });
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" });
  await writeFile(PUBLIC_KEY, publicPem, "utf8");
  console.log(`Wrote ${PUBLIC_KEY} (commit it; the app uses it to encrypt e-mails).`);
  if (args.includes("--set-secret")) {
    const res = spawnSync("gh", ["secret", "set", "RECIPIENTS_PRIVATE_KEY"], { input: privatePem, stdio: ["pipe", "inherit", "inherit"] });
    if (res.status !== 0) throw new Error("gh secret set failed - are you logged in (gh auth login)?");
    console.log("Stored the private key as the secret RECIPIENTS_PRIVATE_KEY. It is not saved anywhere else.");
  } else {
    console.log("Run again with --set-secret to store the private key as a GitHub secret. Nothing else was saved.");
  }
}

// ---- processing the requests from the app --------------------------------------------------------
async function readRequests() {
  const names = (await readdir(REQUESTS_DIR).catch(() => [])).filter((n) => n.endsWith(".json")).sort();
  const out = [];
  for (const name of names) {
    const path = `${REQUESTS_DIR}/${name}`;
    let body = null;
    try {
      body = JSON.parse(await readFile(path, "utf8"));
    } catch {
      console.warn(`recipients: ${name} is not valid JSON - dropped`);
    }
    out.push({ path, body });
  }
  return out;
}

async function processRequests() {
  const requests = await readRequests();
  const key = process.env.RECIPIENTS_PRIVATE_KEY;
  const base = parseRecipients(process.env.KT_SEND_TO);
  const log = await readLog();
  const before = key || !log.length ? applyLog(base, log, key) : base;
  let list = before;
  let changed = false;
  let wantsCheck = false;

  for (const { path, body } of requests) {
    if (body?.op === "add" && typeof body.enc === "string") {
      if (!key) {
        console.warn("recipients: RECIPIENTS_PRIVATE_KEY is not set - cannot read the add request, dropped");
      } else {
        try {
          const email = decryptEmail(body.enc, key);
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("not an e-mail address");
          if (!list.some((r) => r.toLowerCase() === email.toLowerCase())) {
            log.push({ op: "add", enc: body.enc });
            list = [...list, email];
            changed = true;
            console.log(`recipients: added ${maskEmail(email)}`);
          }
        } catch (e) {
          console.warn(`recipients: an add request was unreadable (${e.message}) - dropped`);
        }
      }
    } else if (body?.op === "remove" && typeof body.id === "string") {
      if (list.some((r) => recipientId(r) === body.id)) {
        log.push({ op: "remove", id: body.id });
        list = list.filter((r) => recipientId(r) !== body.id);
        changed = true;
        console.log(`recipients: removed ${body.id}`);
      }
    } else if (body?.op === "check") {
      wantsCheck = true;
    } else if (body) {
      console.warn(`recipients: unknown request in ${path} - dropped`);
    }
    await rm(path, { force: true });
  }

  if (changed) {
    await writeJson(LOG_FILE, log);
    // someone who joins today gets today's lunch, not the whole week's history
    const newcomers = list.filter((r) => !before.some((b) => b.toLowerCase() === r.toLowerCase()));
    if (newcomers.length) await skipPastDays(newcomers);
  }
  return { list, changed, wantsCheck };
}

async function skipPastDays(newcomers) {
  const sent = JSON.parse(await readFile("sent.json", "utf8").catch(() => "{}"));
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Prague" });
  for (const date of Object.keys(sent)) {
    if (date >= today) continue;
    for (const who of newcomers) markSent(sent, date, who, "joined-later");
  }
  await writeJson("sent.json", sent);
}

// ---- who is connected to the bot account? --------------------------------------------------------
async function checkConnections(list) {
  const { KT_EMAIL, KT_PASSWORD } = process.env;
  if (!KT_EMAIL || !KT_PASSWORD) throw new Error("KT_EMAIL / KT_PASSWORD are missing");
  const jar = new Map();
  const http = async (path, { method = "GET", json } = {}) => {
    const headers = { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), Accept: "application/json, text/plain, */*" };
    if (json !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(BASE + path, { method, headers, body: json === undefined ? undefined : JSON.stringify(json), redirect: "manual" });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const eq = pair.indexOf("=");
      jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    return res;
  };
  await http("/login");
  const md5 = createHash("md5").update(KT_PASSWORD).digest("hex");
  const login = await (await http("/login/create?=&format=json&voucher=false", { method: "POST", json: { email: KT_EMAIL, password: md5 } })).json();
  if (login.code !== 0) throw new Error(`Login failed: ${login.message ?? "unknown error"}`);

  // the list of connected people comes with the share form of a day; try today, then days with a lunch
  const lunches = JSON.parse(await readFile("lunches.json", "utf8").catch(() => "[]"));
  const dates = [new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Prague" }), ...lunches.map((l) => l.date).sort().reverse()];
  for (const iso of [...new Set(dates)].slice(0, 6)) {
    const [y, m, d] = iso.split("-");
    const res = await (await http(`/user/settings/share/item/diary-time/form/${d}.${m}.${y}/3?format=json`)).json().catch(() => null);
    if (res?.code === 0 && Array.isArray(res.data?.identifierOptions)) {
      const connected = new Set(res.data.identifierOptions.map((o) => o.userFromIdentifier?.toLowerCase()));
      return list.map((r) => ({ email: r, state: connected.has(r.toLowerCase()) ? "connected" : "waiting" }));
    }
  }
  throw new Error("could not read the list of connected people from Kalorické tabulky");
}

// ---- publishing to the status branch (what the app reads) -----------------------------------------
async function publish(report) {
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo } = process.env;
  if (!token || !repo) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  const gh = (path, opts = {}) =>
    fetch(`https://api.github.com/repos/${repo}${path}`, { ...opts, headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", ...(opts.headers ?? {}) } });
  const file = "status/recipients.json";
  const cur = await gh(`/contents/${file}?ref=status`);
  const sha = cur.ok ? (await cur.json()).sha : undefined;
  const res = await gh(`/contents/${file}`, {
    method: "PUT",
    body: JSON.stringify({ message: "status: recipients", content: Buffer.from(JSON.stringify(report, null, 2) + "\n").toString("base64"), branch: "status", sha }),
  });
  if (!res.ok) throw new Error(`publishing recipients status failed (HTTP ${res.status})`);
  console.log("recipients: status published");
}

async function report(list, error) {
  let people;
  try {
    people = error ? list.map((email) => ({ email, state: "unknown" })) : await checkConnections(list);
  } catch (e) {
    console.warn(`recipients: ${e.message}`);
    people = list.map((email) => ({ email, state: "unknown" }));
    error = e.message;
  }
  await publish({
    updatedAt: new Date().toISOString(),
    error: error ?? null,
    people: people.map((p) => ({ id: recipientId(p.email), label: maskEmail(p.email), state: p.state })),
  });
}

// ---- main ----------------------------------------------------------------------------------------
if (command === "keygen") {
  await keygen();
} else if (command === "process") {
  await mkdir(REQUESTS_DIR, { recursive: true });
  const { list, changed, wantsCheck } = await processRequests();
  if (args.includes("--check") || changed || wantsCheck) await report(list);
  else console.log("recipients: nothing to do");
} else if (command === "list") {
  for (const r of await loadRecipients()) console.log(r);
} else {
  console.error("Usage: node recipients-cli.mjs keygen [--set-secret] | process [--check] | list");
  process.exit(1);
}
