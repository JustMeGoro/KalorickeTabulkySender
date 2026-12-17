// Reads screenshots of a Kalorické tabulky diary entry that the app uploaded to calibration/ocr/, and turns them
// into a table of ingredients (name, grams, optional macros) for the Calibration tab.
//
//   node calibration-cli.mjs ocr
//
// Result for calibration/ocr/<id>.jpg goes to status/calibration/<id>.json on the `status` branch (the app polls it);
// the screenshot is deleted afterwards. Needs GEMINI_API_KEY, and GITHUB_TOKEN + GITHUB_REPOSITORY to publish.
import { readdir, readFile, rm } from "node:fs/promises";

try {
  process.loadEnvFile(".env");
} catch {
  // .env is optional
}

const OCR_DIR = "calibration/ocr";

async function publish(id, result) {
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo } = process.env;
  if (!token || !repo) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const gh = (path, opts = {}) =>
    fetch(`https://api.github.com/repos/${repo}${path}`, { ...opts, headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", ...(opts.headers ?? {}) } });
  const file = `status/calibration/${id}.json`;
  const cur = await gh(`/contents/${file}?ref=status`);
  const sha = cur.ok ? (await cur.json()).sha : undefined;
  const res = await gh(`/contents/${file}`, {
    method: "PUT",
    body: JSON.stringify({ message: "status: calibration", content: Buffer.from(JSON.stringify(result, null, 2) + "\n").toString("base64"), branch: "status", sha }),
  });
  if (!res.ok) throw new Error(`publishing the result failed (HTTP ${res.status})`);
}

const prompt = `This is a screenshot of one meal in the Czech calorie diary "Kalorické tabulky". List every food row you can read.
For each row return: "name" (the food name as written), "grams" (the amount in grams; when the row shows another unit such as ml,
pieces or a portion and no gram weight, give your best gram estimate), and the macros of that row when they are shown:
"kcal", "protein", "carbs", "fat" (numbers, omit a macro that is not visible). Ignore totals, headers, advertisements and
menus. If the picture is not a food diary entry, return an empty list. Use numbers with a dot as the decimal separator.`;

const schema = {
  type: "OBJECT",
  properties: {
    items: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          name: { type: "STRING" },
          grams: { type: "NUMBER" },
          kcal: { type: "NUMBER", nullable: true },
          protein: { type: "NUMBER", nullable: true },
          carbs: { type: "NUMBER", nullable: true },
          fat: { type: "NUMBER", nullable: true },
        },
        required: ["name", "grams"],
      },
    },
  },
  required: ["items"],
};

const clean = (v) => (Number.isFinite(v) && v >= 0 ? Math.round(v * 10) / 10 : undefined);

if (process.argv[2] !== "ocr") {
  console.error("Usage: node calibration-cli.mjs ocr");
  process.exit(1);
}

const files = (await readdir(OCR_DIR).catch(() => [])).filter((n) => /\.jpe?g$/i.test(n)).sort();
if (!files.length) {
  console.log("calibration: no screenshots to read");
  process.exit(0);
}
const { generateJson } = await import("./gemini.mjs");

for (const name of files) {
  const id = name.replace(/\.[^.]+$/, "");
  const path = `${OCR_DIR}/${name}`;
  console.log(`calibration: reading ${name}`);
  let result;
  try {
    const image = await readFile(path);
    const answer = await generateJson(prompt, schema, [{ mimeType: "image/jpeg", data: image.toString("base64") }]);
    const items = (answer.items ?? [])
      .filter((i) => String(i.name ?? "").trim() && Number.isFinite(i.grams) && i.grams > 0)
      .map((i) => ({ name: String(i.name).trim(), grams: Math.round(i.grams * 10) / 10, kcal: clean(i.kcal), protein: clean(i.protein), carbs: clean(i.carbs), fat: clean(i.fat) }));
    console.log(`  ${items.length} row(s) found`);
    result = { id, ok: true, items, readAt: new Date().toISOString() };
  } catch (e) {
    console.warn(`  failed: ${e.message}`);
    result = { id, ok: false, error: e.message, items: [], readAt: new Date().toISOString() };
  }
  try {
    await publish(id, result);
  } catch (e) {
    console.warn(`  ${e.message}`);
  }
  await rm(path, { force: true });
}
