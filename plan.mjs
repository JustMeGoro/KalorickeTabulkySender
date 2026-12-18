// What exactly goes into the diary for one day: the menu ingredients (grams corrected from the photo),
// extra foods seen on the tray, and the user's answers to "is this part of your lunch?".
//
// portions.json  { "<date>": { meal, photoHash, createdAt, items: [{name, grams}],
//                              extras: [{ id, name, grams, confident, box, note }],
//                              notified, closed } }
// answers/<date>.json  written by the phone app: { "<extra id>": { action: "add" | "skip", name, grams } }
//
// An extra seen with confidence is added by itself; an unsure one is only added when the user says "add".
import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";

const readJson = (path, fallback) => readFile(path, "utf8").then(JSON.parse, () => fallback);

export const readPortions = () => readJson("portions.json", {});
export const writePortions = (all) => writeFile("portions.json", JSON.stringify(all, null, 2) + "\n", "utf8");
export const readAnswers = (key) => readJson(`answers/${key}.json`, null);
export const readPhotoMeta = (key) => readJson(`photos/${key}.json`, null);
export const hashFile = (bytes) => createHash("sha256").update(bytes).digest("hex").slice(0, 16);

// Finds the meal for a day and optional slot ("Oběd 1", "Oběd 2", ...) from menu.json, falling back to lunches.json.
export async function findMeal(date, slot = null) {
  if (slot) {
    const menu = await readJson("menu.json", null);
    const day = menu?.days?.find((d) => d.date === date);
    const found = day?.meals?.find((m) => m.type === "main" && m.slot === slot);
    if (found) return { date, slot: found.slot, name: found.name };
  }
  const lunches = await readJson("lunches.json", []);
  return lunches.find((l) => l.date === date) ?? null;
}

// Lists all uploaded lunch photos for one day: photos/<date>-1.jpg, photos/<date>-2.jpg, or legacy photos/<date>.jpg.
export async function listDayPhotos(date) {
  const names = (await readdir("photos").catch(() => [])).filter((n) => n.endsWith(".jpg")).sort();
  const out = [];
  for (const name of names) {
    if (name !== `${date}.jpg` && !name.startsWith(`${date}-`)) continue;
    const key = name.slice(0, -4);
    const meta = await readPhotoMeta(key);
    const suffix = key.length > date.length ? key.slice(date.length + 1) : null;
    const slot = meta?.slot ?? (suffix && /^\d+$/.test(suffix) ? `Oběd ${suffix}` : null);
    const recipients = Array.isArray(meta?.recipients) ? meta.recipients : "all";
    out.push({ key, date, slot, meal: meta?.meal ?? null, recipients });
  }
  return out;
}

// Extras the user still has to decide about (unsure ones without an answer).
export function openQuestions(entry, answers) {
  if (!entry || entry.closed) return [];
  return (entry.extras ?? []).filter((e) => !e.confident && !answers?.[e.id]);
}

// Final list for the diary: [{ name, grams }]
export async function finalItems(date) {
  const entry = (await readPortions())[date];
  if (!entry) return null;
  const answers = await readAnswers(date);
  const items = [...entry.items];
  for (const e of entry.extras ?? []) {
    const answer = answers?.[e.id];
    if (e.confident && answer?.action !== "skip") items.push({ name: answer?.name || e.name, grams: Number(answer?.grams) || e.grams, extra: true });
    else if (!e.confident && answer?.action === "add") items.push({ name: answer.name || e.name, grams: Number(answer.grams) || e.grams, extra: true });
  }
  return items;
}

// Every ingredient name that may need a Kalorické tabulky match (menu ingredients are handled by match.mjs).
export async function extraNames() {
  const names = new Set();
  for (const [date, entry] of Object.entries(await readPortions())) {
    for (const e of entry.extras ?? []) names.add(e.name);
    const answers = await readAnswers(date);
    for (const a of Object.values(answers ?? {})) if (a?.action === "add" && a.name) names.add(a.name);
  }
  return [...names];
}

export async function closeDay(date) {
  const all = await readPortions();
  if (all[date] && !all[date].closed) {
    all[date].closed = true;
    await writePortions(all);
  }
}
