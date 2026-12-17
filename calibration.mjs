// Calibration examples made in the "Calibration" tab of the phone app: a photo of some food together with what
// it really weighed. portion.mjs shows a few of them to Gemini next to the lunch photo, so the gram estimates
// get closer to reality the more examples there are. (Gemini is not retrained; the examples go into the prompt.)
//
// calibration/<id>.jpg   the photo (1280 px)
// calibration/<id>.json  { id, createdAt, note, items: [{ name, grams, kcal?, protein?, carbs?, fat? }] }
import { readFile, readdir } from "node:fs/promises";

export const CALIBRATION_DIR = "calibration";

export async function loadCalibrations() {
  const names = (await readdir(CALIBRATION_DIR).catch(() => [])).filter((n) => n.endsWith(".json"));
  const out = [];
  for (const name of names) {
    try {
      const entry = JSON.parse((await readFile(`${CALIBRATION_DIR}/${name}`, "utf8")).replace(/^\uFEFF/, ""));
      const photo = await readFile(`${CALIBRATION_DIR}/${name.replace(/\.json$/, ".jpg")}`).catch(() => null);
      if (photo && Array.isArray(entry.items) && entry.items.length) out.push({ ...entry, id: entry.id ?? name.replace(/\.json$/, ""), photo });
    } catch {
      console.warn(`calibration: ${name} could not be read - skipped`);
    }
  }
  return out.sort((a, b) => String(b.createdAt ?? b.id).localeCompare(String(a.createdAt ?? a.id)));
}

const words = (s) => String(s).toLowerCase().split(/[^a-zá-ž0-9]+/i).filter((w) => w.length >= 4).map((w) => w.slice(0, 4));

// examples that share ingredients with the lunch come first, newer ones before older ones
export function pickReferences(entries, ingredientNames, max = 4) {
  const wanted = new Set(ingredientNames.flatMap(words));
  return entries
    .map((entry, index) => ({ entry, index, score: entry.items.filter((i) => words(i.name).some((w) => wanted.has(w))).length }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, max)
    .map((x) => x.entry);
}

const num = (v) => (Number.isFinite(v) ? v : undefined);
export function describeEntry(entry) {
  return entry.items
    .map((i) => {
      const macros = [["kcal", i.kcal], ["protein", i.protein], ["carbs", i.carbs], ["fat", i.fat]].filter(([, v]) => num(v) !== undefined);
      return `${i.name} ${i.grams} g${macros.length ? ` (${macros.map(([k, v]) => `${k} ${v}`).join(", ")})` : ""}`;
    })
    .join("; ");
}

// text that goes in front of the normal prompt, and the images (in the same order) to send before the lunch photo
export function referenceIntro(refs) {
  if (!refs.length) return "";
  return `The first ${refs.length} image(s) are REFERENCE examples that the user weighed exactly. Use them to judge scale and portion size. They are NOT the lunch to analyse:\n${refs
    .map((r, i) => `Reference ${i + 1}: ${describeEntry(r)}${r.note ? ` - ${r.note}` : ""}`)
    .join("\n")}\nThe LAST image is the lunch to analyse.\n\n`;
}
