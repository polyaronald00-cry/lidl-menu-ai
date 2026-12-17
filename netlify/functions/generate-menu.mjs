// Netlify Function: napi Lidl árak betöltése az Árnyom/GVH CSV-ből,
// majd kizárólag a CSV-ben szereplő termékekből menü generálása.
function norm(s) {
  return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
}
function parseCSV(text) {
  const first = text.split(/\r?\n/, 1)[0] || "";
  const delimiter = (first.match(/;/g) || []).length > (first.match(/,/g) || []).length ? ";" : ",";
  const rows = [];
  let row = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      if (quoted && text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = !quoted;
    } else if (c === delimiter && !quoted) {
      row.push(cell); cell = "";
    } else if ((c === "\n" || c === "\r") && !quoted) {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some(v => String(v).trim())) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some(v => String(v).trim())) rows.push(row);
  return rows;
}
function findCol(headers, tests, excluded = []) {
  // Először a pontos, névmezőre utaló fejléceket keressük.
  const exact = headers.findIndex(h => tests.includes(norm(h)));
  if (exact >= 0) return exact;
  return headers.findIndex(h =>
    tests.some(t => norm(h).includes(t)) &&
    !excluded.some(x => norm(h).includes(x))
  );
}
function num(v) {
  const s = String(v || "").replace(/\s/g, "").replace(/[Ft]/gi, "").replace(",", ".");
  const n = Number(s.replace(/[^\d.-]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}
function productRows(csv) {
  const rows = parseCSV(csv);
  if (rows.length < 2) throw new Error("Az árlista üres vagy nem olvasható.");
  const h = rows[0].map(norm);
  const chainCol = findCol(h, ["lanc", "kereskedo", "uzletlanc", "bolt"]);
  const nameCol = findCol(
    h,
    ["termek neve", "termeknev", "megnevezes", "termek megnevezese", "nev"],
    ["id", "azonosito", "kod", "cikkszam", "ean", "vonalkod"]
  );
  const packCol = findCol(h, ["kiszereles", "meret", "mennyiseg"]);
  const minCol = findCol(h, ["legalacsonyabb", "minimum", "min_ar", "min ar"]);
  const maxCol = findCol(h, ["legmagasabb", "maximum", "max_ar", "max ar"]);
  const unitCol = findCol(h, ["egyseg", "unit"]);
  if ([chainCol, nameCol, minCol, maxCol].some(i => i < 0)) {
    throw new Error("Az Árnyom CSV oszlopai megváltoztak; az árlista automatikus feldolgozása leállt, hogy ne mutasson téves árakat.");
  }
  const out = [];
  for (const r of rows.slice(1)) {
    if (!norm(r[chainCol]).includes("lidl")) continue;
    const name = String(r[nameCol] || "").trim();
    // Védőellenőrzés: cikkszám/azonosító soha ne jelenhessen meg terméknévként.
    if (!name || /^(lidl[-_])?\d{5,}$/i.test(name) || /^(termek[-_]?id|id|azonosito|cikkszam)$/i.test(norm(name))) continue;
    const low = num(r[minCol]), high = num(r[maxCol]);
    if (!low || !high || high < low) continue;
    const unit = unitCol >= 0 ? String(r[unitCol] || "").trim() : "";
    const pack = packCol >= 0 ? String(r[packCol] || "").trim() : "";
    out.push({
      id: `lidl-${out.length + 1}`,
      name, pack, unit,
      minPrice: low, maxPrice: high,
      label: pack || unit || "kiszerelés nincs megadva"
    });
  }
  if (!out.length) throw new Error("A napi CSV-ben nem találtam feldolgozható Lidl-termékeket.");
  return out;
}

export default async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return Response.json({ error: "Hiányzik az OPENAI_API_KEY beállítás." }, { status: 503 });

  try {
    const body = await req.json();
    const budget = Math.max(1000, Math.min(300000, Number(body.budget) || 25000));
    const people = Math.max(1, Math.min(12, Number(body.people) || 2));
    const mealsPerDay = Math.max(1, Math.min(5, Number(body.mealsPerDay) || 3));
    const dayName = String(body.dayName || "Hétfő").slice(0, 20);

    const csvResponse = await fetch("https://arnyom.hu/letoltes/arak-ma.csv", {
      headers: { "User-Agent": "LidlMenuPlanner/1.0" }
    });
    if (!csvResponse.ok) throw new Error(`Az Árnyom napi árlistája most nem érhető el (HTTP ${csvResponse.status}).`);
    const csv = await csvResponse.text();
    const catalog = productRows(csv);

    const prefs = {
      all: "változatos, vegyes étrend",
      meat: "többségében húsos ételek",
      light: "könnyebb, zöldséges ételek",
      cheap: "pénztárcabarát ételek"
    };
    const priorities = {
      variety: "változatosság",
      quick: "gyors elkészíthetőség",
      leftovers: "alapanyagok újrafelhasználása és maradékmentés"
    };
    const prompt = `Készíts EGY NAPRA (${dayName}) menüt ${people} főre, ${mealsPerDay} étkezéssel.
Napi költségkeret: ${budget} Ft. Étrend: ${prefs[body.pref] || prefs.all}.
Szempont: ${priorities[body.priority] || priorities.variety}.
Kerülendő: ${String(body.avoid || "nincs").slice(0,160)}.

SZIGORÚ: kizárólag az alábbi Lidl árkatalógusban szereplő termékeket használd.
Más alapanyagot ne adj hozzá, és ne találj ki terméket vagy árat.
A catalogId-t pontosan másold át. A quantity a megadott egységben értendő.
A termékeknél az alsó és felső ár közötti intervallumot használd.
Ha nincs elegendő alapanyag, jelezd a JSON "error" mezőben.
KATALÓGUS:
${JSON.stringify(catalog)}
Csak JSON:
{"plan":[{"day":"${dayName}","meals":[{"type":"Reggeli","name":"...","description":"...","instructions":"..."}]}],
"shopping":[{"catalogId":"...","quantity":1}],
"error":""}
Pontosan ${mealsPerDay} étkezés legyen.`;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25000);
    let response;
    try {
      response = await fetch("https://api.openai.com/v1/responses", {
        method: "POST", signal: controller.signal,
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: "gpt-4.1-mini", input: prompt, max_output_tokens: 2400,
          text: { format: { type: "json_object" } }
        })
      });
    } finally { clearTimeout(timeout); }

    const raw = await response.text();
    let result;
    try { result = JSON.parse(raw); } catch { throw new Error(`Érvénytelen AI-válasz (HTTP ${response.status}).`); }
    if (!response.ok) throw new Error(result.error?.message || `AI hiba (HTTP ${response.status}).`);
    const output = (result.output || []).flatMap(x => x.content || []).find(x => x.type === "output_text")?.text || result.output_text;
    if (!output) throw new Error("Az AI üres választ adott.");
    const parsed = JSON.parse(output);
    if (parsed.error) throw new Error(parsed.error);
    if (!Array.isArray(parsed.plan) || parsed.plan.length !== 1 ||
        !Array.isArray(parsed.plan[0].meals) || parsed.plan[0].meals.length !== mealsPerDay ||
        !Array.isArray(parsed.shopping)) throw new Error("Hiányos menüterv érkezett.");

    const byId = new Map(catalog.map(p => [p.id, p]));
    const shopping = parsed.shopping.map(item => {
      const p = byId.get(item.catalogId);
      const q = Number(item.quantity);
      if (!p || !Number.isFinite(q) || q <= 0) throw new Error("Az AI nem a katalógusból választott terméket. Próbáld újra.");
      return {
        name: p.name, quantity: `${q} ${p.label || p.unit || "egység"}`,
        priceMin: Math.round(p.minPrice * q),
        priceMax: Math.round(p.maxPrice * q),
        priceStatus: "verified",
        source: "Árnyom – GVH Árfigyelő napi adat",
        checked: false
      };
    });
    const date = new Date().toISOString().slice(0,10);
    return Response.json({
      plan: parsed.plan.map(d => ({ ...d, day: dayName })),
      shopping,
      priceDate: date,
      catalogCount: catalog.length,
      priceSource: "Árnyom / GVH Árfigyelő",
      budgetNote: "A végösszeg a Lidl-lánc jelentett legalacsonyabb és legmagasabb bolti ára közötti intervallum. Nem garantálja a gyomaendrődi üzlet konkrét polcárát vagy készletét."
    });
  } catch (error) {
    const message = error?.name === "AbortError" ? "A napi menü generálása túllépte a 25 másodpercet. Próbáld újra." : (error?.message || "Ismeretlen hiba.");
    return Response.json({ error: message }, { status: 500 });
  }
};
