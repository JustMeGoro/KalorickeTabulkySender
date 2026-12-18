// Runs the whole pipeline:
//   menu -> lunches -> ingredients -> match -> write to the bot diary -> send to your main account
//
//   node daily.mjs                      dry run for today
//   node daily.mjs --go                 really write and send today's lunch
//   node daily.mjs --week [--go]        every day with a lunch from today to Sunday
//                                       (on Saturday/Sunday: the whole next week)
//   node daily.mjs --date 2026-10-14 [--go]
//   add --photos to hold each day back until its lunch photo (photos/<date>.jpg) exists, and to take the
//   gram amounts from that photo; without one the estimate is sent at CUTOFF_HOUR (default 20) that day.
//
// Days already sent (sent.json) are skipped, and days without a lunch (weekends, holidays) are ignored,
// so it is safe to run this as often as you like.
//
// In GitHub Actions the progress is also published for the Dashboard tab of the phone app (status.mjs).
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { loadRecipients, missingRecipients, recipientId } from "./recipients.mjs";
import * as status from "./status.mjs";
import { closeDay, hashFile, listDayPhotos, openQuestions, readAnswers, readPortions, writePortions } from "./plan.mjs";

try {
  process.loadEnvFile(".env");
} catch {
  // .env is optional if the variables are already set in the environment
}
const RECIPIENTS = await loadRecipients();
if (!RECIPIENTS.length) {
  console.error("KT_SEND_TO is empty - put the recipients' e-mails (comma-separated) in .env");
  process.exit(1);
}

const args = process.argv.slice(2);
const GO = args.includes("--go");
const WEEK = args.includes("--week");
const PHOTOS = args.includes("--photos"); // wait for the lunch photo before sending (see below)
const di = args.indexOf("--date");

const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

const start = di >= 0 ? new Date(`${args[di + 1]}T12:00:00`) : addDays(new Date(), 0);
let first = start;
let last = start;
if (WEEK) {
  const dow = start.getDay(); // 0 = Sunday, 6 = Saturday
  if (dow === 0 || dow === 6) first = addDays(start, dow === 6 ? 2 : 1); // next Monday
  last = addDays(first, (7 - first.getDay()) % 7); // that week's Sunday
}
const wanted = [];
for (let d = first; iso(d) <= iso(last); d = addDays(d, 1)) wanted.push(iso(d));

// ---- output: console + the dashboard's terminal -------------------------------------------------------
const levelOf = (text, fromStderr) => {
  if (/\b(Error|TypeError|failed|Failed|exit \d)\b/.test(text)) return "error";
  if (fromStderr || /HTTP [45]\d\d|no answer|trying next model|^\s*!/.test(text)) return "warn";
  return "info";
};
function out(text, level = "info") {
  (level === "error" ? console.error : console.log)(text);
  status.line(level, text);
}

// Runs one script and streams its output line by line. Resolves to true when it exits with 0.
function runScript(script, scriptArgs) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...scriptArgs], { stdio: ["ignore", "pipe", "pipe"] });
    for (const [stream, fromStderr] of [[child.stdout, false], [child.stderr, true]]) {
      let buffer = "";
      const flush = (final) => {
        const parts = buffer.split(/\r?\n/);
        buffer = final ? "" : parts.pop();
        for (const text of final ? parts.filter(Boolean) : parts) {
          if (text.trim() || !final) out(text, levelOf(text, fromStderr));
        }
      };
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        buffer += chunk;
        flush(false);
      });
      stream.on("end", () => flush(true));
    }
    child.on("close", (code) => resolve(code === 0));
    child.on("error", (e) => {
      out(`Error: could not start ${script}: ${e.message}`, "error");
      resolve(false);
    });
  });
}

const finishRun = async (state, summary, code) => {
  await status.finish(state, summary);
  process.exit(code);
};

// A pipeline step with a phase in the dashboard. On failure the cause is worked out from the terminal output.
async function step(title, script, scriptArgs, { phase, label, day = null, fatal = true }) {
  out(`\n=== ${title} ===`, "step");
  status.phase(phase, label, "running", "", day);
  const ok = await runScript(script, scriptArgs);
  if (ok) {
    status.phase(phase, label, "done", "", day);
    return true;
  }
  status.publish(); // a failure is always worth showing
  const why = status.explain(phase, status.recentLines());
  status.phase(phase, label, "failed", why.reason, day);
  status.setFailure(label, day, why);
  out(`\nStep "${title}" failed. ${why.reason}. ${why.hint}`, "error");
  if (fatal) await finishRun("failed", `${label} failed: ${why.reason}`, 1);
  return false;
}

status.setDays(wanted);
await status.init();
out(`Days: ${wanted.join(", ")}  (${GO ? "REAL RUN" : "dry run, add --go to write and send"})`);

await step("Download menu", "scrape.mjs", [], { phase: "menu", label: "Downloading the canteen menu" });
await step("Pick lunches", "lunches.mjs", [], { phase: "lunches", label: "Picking the lunch for each day" });

const lunches = JSON.parse(await readFile("lunches.json", "utf8"));
const sent = await readFile("sent.json", "utf8").then(JSON.parse, () => ({}));
const pending = wanted.filter((d) => lunches.some((l) => l.date === d) && missingRecipients(sent[d], RECIPIENTS).length > 0);
for (const d of wanted) {
  if (!lunches.some((l) => l.date === d)) out(`${d}: no lunch - skipped`);
  else if (!pending.includes(d)) out(`${d}: already sent to everyone - skipped`);
  else if (sent[d]) out(`${d}: still to send to ${missingRecipients(sent[d], RECIPIENTS).join(", ")}`);
}

// Photo mode: a day is sent once a lunch photo (photos/<date>-1.jpg, photos/<date>-2.jpg, or legacy photos/<date>.jpg)
// exists for it. Each photo can target all recipients or a chosen subset (photos/<key>.json).
// Without a photo the remaining unsent recipients wait until CUTOFF_HOUR (default 20), then get the default estimate.
const today = iso(new Date());
const cutoffHour = Number(process.env.CUTOFF_HOUR ?? 20);
const pastCutoff = (d) => d < today || (d === today && new Date().getHours() >= cutoffHour);
const beforeCutoff = (d) => d === today && new Date().getHours() < cutoffHour;

const portionsNow = PHOTOS ? await readPortions() : {};
const todoTasks = [];
const onHold = [];
const activeDays = new Set();

for (const d of pending) {
  const dayPhotos = PHOTOS ? await listDayPhotos(d) : [];
  const covered = new Set();

  for (const p of dayPhotos) {
    const targets = p.recipients === "all" ? RECIPIENTS : RECIPIENTS.filter((r) => p.recipients.includes(recipientId(r)));
    const missing = missingRecipients(sent[d], targets);
    if (!missing.length) continue;

    const entry = portionsNow[p.key];
    if (entry && beforeCutoff(d)) {
      const same = entry.photoHash === hashFile(await readFile(`photos/${p.key}.jpg`));
      const open = same ? openQuestions(entry, await readAnswers(p.key)) : [];
      if (open.length) {
        onHold.push(p.slot ? `${d} (${p.slot})` : d);
        out(`${p.key}: waiting for your answer in the app (${open.map((e) => e.name).join(", ")})`);
        for (const r of missing) covered.add(r);
        continue;
      }
    }

    todoTasks.push({ date: d, key: p.key, slot: p.slot, recipients: p.recipients, hasPhoto: true });
    activeDays.add(d);
    for (const r of missing) covered.add(r);
  }

  if (!PHOTOS || pastCutoff(d)) {
    const uncovered = missingRecipients(sent[d], RECIPIENTS).filter((r) => !covered.has(r));
    if (uncovered.length) {
      todoTasks.push({ date: d, key: d, slot: null, recipients: uncovered.map(recipientId), hasPhoto: false });
      activeDays.add(d);
    }
  }
}

if (PHOTOS) {
  for (const d of pending) {
    const dayTasks = todoTasks.filter((t) => t.date === d);
    if (dayTasks.length) {
      const anyPhoto = dayTasks.some((t) => t.hasPhoto);
      const labels = dayTasks.map((t) => t.slot ?? (t.hasPhoto ? "photo" : "estimate")).join(", ");
      out(`${d}: ${anyPhoto ? `photo found (${labels})` : "no photo, sending the estimate"}`);
      status.phase("photo", anyPhoto ? "Lunch photo received" : "No photo - using the estimate", "done", "", d);
    } else if (!onHold.some((h) => h.startsWith(d))) {
      out(`${d}: waiting for the lunch photo${d === today ? ` (estimate is sent at ${cutoffHour}:00 without it)` : ""}`);
    }
  }
}
// Real work starts now: from here on the dashboard follows this run.
if (todoTasks.length > 0) status.publish();

// Break the lunches down into ingredients as soon as they are known, even for days still waiting.
const prepare = PHOTOS ? pending : [...activeDays];
if (prepare.length > 0) {
  await step("Ingredients (Gemini)", "ingredients.mjs", [], { phase: "ingredients", label: "Splitting the lunches into ingredients" });
  await step("Match to Kalorické tabulky", "match.mjs", [], { phase: "match", label: "Matching ingredients to foods" });
}
if (todoTasks.length === 0) {
  out("\nNothing to do.");
  const waiting = pending.filter((d) => !activeDays.has(d) && !onHold.some((h) => h.startsWith(d)));
  const notes = [waiting.length && `Waiting for the lunch photo: ${waiting.join(", ")}`, onHold.length && `Waiting for your answer: ${onHold.join(", ")}`].filter(Boolean);
  await finishRun("success", notes.join(" - ") || "Nothing to do", 0);
}

const failed = [];
const asking = [];
const doneLabels = [];
for (const task of todoTasks) {
  const { date, key, slot, recipients, hasPhoto } = task;
  const tag = slot ? `${date} (${slot})` : date;
  let ok = true;
  if (PHOTOS && hasPhoto) {
    const pArgs = ["--date", date, "--key", key, ...(slot ? ["--slot", slot] : [])];
    ok = await step(`Portions from photo ${tag}`, "portion.mjs", pArgs, { phase: "portions", label: "Reading the portions from the photo", day: date, fatal: false });
    if (ok) {
      const entry = (await readPortions())[key];
      const open = entry ? openQuestions(entry, await readAnswers(key)) : [];
      if (open.length && !entry.notified) {
        const names = open.map((e) => e.name).join(", ");
        await runScript("notify.mjs", ["--title", "Is this part of your lunch?", "--body", `${names} - ${tag}. Tap to answer.`, "--url", "./?q=1", "--tag", `q-${key}`]);
        const all = await readPortions();
        all[key].notified = true;
        await writePortions(all);
      }
      if (open.length && beforeCutoff(date)) {
        status.phase("question", "Waiting for your answer", "waiting", `Unsure about: ${open.map((e) => e.name).join(", ")}`, date);
        out(`${tag}: waiting for your answer in the app (${open.map((e) => e.name).join(", ")})`);
        asking.push(tag);
        continue;
      }
      if (open.length) out(`${tag}: no answer before the cutoff - the unsure items are left out`, "warn");
      if (entry?.extras?.length) {
        ok = await step("Match the extra foods", "match.mjs", [], { phase: "match-extras", label: "Matching the extra foods", day: date, fatal: false });
      }
    }
  }
  const wArgs = ["--date", date, "--key", key, ...(slot ? ["--slot", slot] : []), ...(GO ? ["--write", "--replace"] : [])];
  const sArgs = ["--date", date, ...(Array.isArray(recipients) ? ["--to", recipients.join(",")] : []), ...(GO ? ["--send"] : [])];
  ok =
    ok &&
    (await step(`Write ${tag}`, "write.mjs", wArgs, { phase: "write", label: "Writing the foods into the diary", day: date, fatal: false })) &&
    (await step(`Send ${tag}`, "send.mjs", sArgs, { phase: "send", label: "Sharing the lunch", day: date, fatal: false }));
  if (ok && GO && PHOTOS && hasPhoto) await closeDay(key);
  if (ok) doneLabels.push(tag);
  else failed.push(tag);
}

if (failed.length) {
  out(`\nFailed: ${failed.join(", ")} - run again to retry them (finished ones are skipped).`, "error");
  await finishRun("failed", `Failed: ${failed.join(", ")}`, 1);
}
out(GO ? `\nAll done: ${doneLabels.join(", ")}.` : `\nDry run finished. Run again with --go to do it for real.`);
const summary = [doneLabels.length && (GO ? `Sent ${doneLabels.join(", ")}` : "Dry run finished"), asking.length && `Waiting for your answer: ${asking.join(", ")}`].filter(Boolean).join(" - ");
await finishRun("success", summary || "Nothing to do", 0);
