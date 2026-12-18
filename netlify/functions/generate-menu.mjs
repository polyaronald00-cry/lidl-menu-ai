// Cloudflare Pages Function – Szütyő menütervező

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
      if (quoted && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (c === delimiter && !quoted) {
      row.push(cell);
      cell = "";
    } else if ((c === "\n" || c === "\r") && !quoted) {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      if (row.some(v => String(v).trim())) rows.push(row);
      row = [];
    } else {
      cell += c;
    }
  }

  row.push(cell);
  if (row.some(v => String(v).trim())) rows.push(row);
  return rows;
}

function num(v) {
  const s = String(v ?? "").replace(/\s/g, "").replace(/[Ft]/gi, "").replace(",", ".");
  const n = Number(s.replace(/[^\d.-]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function productRows(csv) {
  const rows = parseCSV(csv);
  if (rows.length < 2) throw new Error("Az árlista üres vagy nem olvasható.");

  const h = rows[0].map(norm);
  const col = name => h.indexOf(name);

  const ix = {
    chain: col("lanc"),
    name: col("termek"),
    unit: col("egyseg"),
    pack: col("kiszereles"),
    min: col("min_ar_ft"),
    max: col("max_ar_ft"),
    minUnit: col("min_egysegar_ft"),
    maxUnit: col("max_egysegar_ft")
  };

  if (Object.values(ix).some(i => i < 0)) {
    throw new Error("Az Árnyom CSV oszlopai megváltoztak; az árlista feldolgozása biztonsági okból leállt.");
  }

  const out = [];

  for (const r of rows.slice(1)) {
    if (!norm(r[ix.chain]).includes("lidl")) continue;

    const name = String(r[ix.name] || "").trim();
    const unit = String(r[ix.unit] || "").trim().toLowerCase();
    const packSize = num(r[ix.pack]);
    const packageMin = num(r[ix.min]);
    const packageMax = num(r[ix.max]);
    const unitMin = num(r[ix.minUnit]);
    const unitMax = num(r[ix.maxUnit]);

    if (!name || !["kg", "l", "db"].includes(unit) || !packageMin || !packageMax || packageMax < packageMin) continue;

    const useUnitPrice = (unit === "kg" || unit === "l") && unitMin && unitMax;

    out.push({
      id: `p${out.length + 1}`,
      name,
      unit,
      packSize,
      priceMin: useUnitPrice ? unitMin : packageMin,
      priceMax: useUnitPrice ? unitMax : packageMax,
      priceUnit: useUnitPrice ? `Ft/${unit}` : "Ft/db",
      packageMin,
      packageMax
    });
  }

  if (!out.length) throw new Error("A napi CSV-ben nem találtam Lidl-termékeket.");
  return out;
}

export async function onRequestPost({ request, env }) {
  const apiKey = env.OPENAI_API_KEY;

  if (!apiKey) {
    return Response.json(
      { error: "Hiányzik az OPENAI_API_KEY beállítás." },
      { status: 503 }
    );
  }

  try {
    const body = await request.json();

    const budget = Math.max(1000, Math.min(300000, Number(body.budget) || 25000));
    const people = Math.max(1, Math.min(12, Number(body.people) || 2));
    const mealsPerDay = Math.max(1, Math.min(5, Number(body.mealsPerDay) || 3));
    const addSoup = Boolean(body.addSoup);
    const selectedMeals = body.selectedMeals && typeof body.selectedMeals === "object"
      ? body.selectedMeals : {};

    const recentMeals = Array.isArray(body.recentMeals)
      ? body.recentMeals.map(x => String(x).slice(0, 100)).slice(-80)
      : [];

    const dayName = String(body.dayName || "Hétfő").slice(0, 20);

    const csvResponse = await fetch("https://arnyom.hu/letoltes/arak-ma.csv", {
      headers: { "User-Agent": "LidlMenuPlanner/1.0" }
    });

    if (!csvResponse.ok) {
      throw new Error(`Az Árnyom napi árlistája nem érhető el (HTTP ${csvResponse.status}).`);
    }

    const catalog = productRows(await csvResponse.text());

    const prefs = {
      all: "változatos, vegyes étrend",
      meat: "többségében húsos ételek",
      light: "könnyebb, zöldséges ételek",
      cheap: "kifejezetten pénztárcabarát ételek"
    };

    const priorities = {
      variety: "változatosság",
      quick: "gyors elkészíthetőség",
      leftovers: "alapanyagok újrafelhasználása és maradékmentés"
    };

    const forceCheap = Boolean(body.forceCheap);
    const requestedMeals = mealsPerDay + (addSoup ? 1 : 0);

    const mealSlots = mealsPerDay === 1
      ? "egy főétkezést"
      : mealsPerDay === 2
        ? "egy reggelit és egy ebédet vagy vacsorát"
        : mealsPerDay === 3
          ? "egy reggelit, egy ebédet és egy vacsorát ebben a sorrendben"
          : `${mealsPerDay} különböző étkezést, a reggeli, ebéd és vacsora jellegét megtartva`;

    const prompt = `Készíts pontosan ${mealsPerDay} főétkezést egy napra (${dayName}), ${people} főre: ${mealSlots}.

${addSoup
  ? "Ezen felül adj hozzá pontosan 1 opcionális levest 'Leves (opcionális)' típussal. A leves nem helyettesítheti a reggelit, ebédet vagy vacsorát."
  : "Ne adj hozzá levest külön étkezésként."}

Napi célkeret: ${budget} Ft. A receptek hozzávalóinak becsült összköltségét a katalógus priceMin és priceMax értékeiből számold.

${forceCheap
  ? "MOST KIFEJEZETTEN OLCSÓBB MENÜT KELL KÉSZÍTENED: válassz alacsony egységárú alapanyagokat, ismételten felhasználható hozzávalókat, olcsó köreteket és egyszerű fogásokat. A cél, hogy a priceMax alapján számolt összeg is a napi keret alatt maradjon."
  : ""}

Étrend: ${prefs[body.pref] || prefs.all}.
KÖTELEZŐ ÉTELVÁLASZTÁS:
A felhasználó által kiválasztott ételneveket pontosan használd, ha megadta őket:
- Reggeli: ${String(selectedMeals["Reggeli"] || "AI válasszon").slice(0, 160)}
- Ebéd: ${String(selectedMeals["Ebéd"] || "AI válasszon").slice(0, 160)}
- Vacsora: ${String(selectedMeals["Vacsora"] || "AI válasszon").slice(0, 160)}
Ha egy kategóriához konkrét étel van kiválasztva, a megfelelő étkezési típusnál pontosan azt az ételt készítsd el, ne helyettesítsd másikkal. A kiválasztott étel teljes receptjét és valamennyi szükséges hozzávalóját add meg. Ha több napos menü készül, a kiválasztott ételt ne ismételd minden nap; csak az első olyan napra használd, ahol az adott étkezéstípus szerepel.
Receptválaszték: ${body.varietyLevel === "classic" ? "közismert, hagyományos, sok helyen készített fogások" : "nagyon változatos, közismert magyar és nemzetközi hétköznapi fogások"}.
Fő szempont: ${priorities[body.priority] || priorities.variety}.
Kerülendő: ${String(body.avoid || "nincs").slice(0, 160)}.

KÖTELEZŐ:
- Kizárólag a katalógusban lévő termékek lehetnek hozzávalók; minden hozzávalóhoz catalogId kell.
- A recept neve/leírása/elkészítése egyezzen a hozzávalókkal. Ne említs olyan alapanyagot vagy fűszert, amely nincs az ingredients tömbben.
- Minden étkezésnél legyen ingredients tömb; quantity a katalógus unit mezője szerinti kg, l vagy db, ${people} főre összesen.
- A priceMax * quantity összegek összege lehetőleg ne haladja meg a napi keretet. Ha nem teljesíthető, akkor is a lehető legolcsóbb megoldást válaszd.
- Reggelihez egyszerű, hétköznapi ételeket válassz: hideg vagy melegszendvics, palacsinta, zabkása, gabonapehely, péksütemény, joghurtos vagy tojásos reggeli. Ne legyen minden nap rántotta.
- Vacsorához jöhet bundás kenyér, melegszendvics, szendvics, quesadilla, házi pizza, főzelék, saláta, tészta vagy könnyű egytálétel.
- Ebédhez váltogasd a magyaros, olasz, görög, német, francia, mexikói és más széles körben ismert európai/amerikai házias fogásokat.
- Kerüld az indiai és más erősen fűszeres, kevésbé hétköznapi irányokat; ne használj curry-t, garam masalát vagy hasonló fűszerkeverékeket.
- Ne ismételd a következő közelmúltbeli fogásokat, és az adott héten belül se legyen két azonos vagy csak alig eltérő recept: ${JSON.stringify(recentMeals)}.
- A különböző napokon váltogasd a fő alapanyagokat és az elkészítési módokat; ne legyen egymás után csirkés étel, és ne legyen minden reggeli tojásos.
- Ne készíts külön bevásárlólistát; azt a szerver az ingredients alapján állítja össze.
- Ha nem tudsz katalógusbeli hozzávalókat rendelni, adj vissza {"error":"..."} választ.

KATALÓGUS (az árak Ft/kg, Ft/l vagy Ft/db egységárak, ahol rendelkezésre állnak):
${JSON.stringify(catalog)}

Csak JSON:
{"plan":[{"day":"${dayName}","meals":[{"type":"Reggeli","name":"...","description":"...","instructions":"...","ingredients":[{"catalogId":"p1","quantity":0.2}]}]}],"error":""}`;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25000);

    let response;

    try {
      response = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model: "gpt-4.1-mini",
          input: prompt,
          max_output_tokens: 3000,
          text: { format: { type: "json_object" } }
        })
      });
    } finally {
      clearTimeout(timeout);
    }

    const raw = await response.text();
    let result;

    try {
      result = JSON.parse(raw);
    } catch {
      throw new Error(`Az AI-szolgáltatás nem JSON-választ adott (HTTP ${response.status}).`);
    }

    if (!response.ok) {
      throw new Error(result.error?.message || `AI hiba (HTTP ${response.status}).`);
    }

    const output = (result.output || [])
      .flatMap(x => x.content || [])
      .find(x => x.type === "output_text")?.text || result.output_text;

    if (!output) throw new Error("Az AI üres választ adott.");

    const parsed = JSON.parse(output);

    if (parsed.error) throw new Error(parsed.error);

    if (
      !Array.isArray(parsed.plan) ||
      parsed.plan.length !== 1 ||
      !Array.isArray(parsed.plan[0].meals) ||
      parsed.plan[0].meals.length !== requestedMeals
    ) {
      throw new Error("Hiányos menüterv érkezett.");
    }

    const byId = new Map(catalog.map(p => [p.id, p]));
    const totals = new Map();

    for (const meal of parsed.plan[0].meals) {
      if (!Array.isArray(meal.ingredients) || !meal.ingredients.length) {
        throw new Error(`A(z) "${meal.name}" ételhez nem érkezett ellenőrzött hozzávalólista.`);
      }

      const ingredientNames = [];

      for (const ingredient of meal.ingredients) {
        const product = byId.get(ingredient.catalogId);
        const quantity = Number(ingredient.quantity);

        if (!product || !Number.isFinite(quantity) || quantity <= 0) {
          throw new Error(`A(z) "${meal.name}" étel egy hozzávalója nem található a Lidl árlistában.`);
        }

        ingredientNames.push(product.name);

        const previous = totals.get(product.id);

        if (previous) {
          previous.quantity += quantity;
        } else {
          totals.set(product.id, { product, quantity });
        }
      }

      meal.ingredientSummary = ingredientNames.join(", ");
    }

    const shopping = [...totals.values()].map(({ product, quantity }) => ({
      name: product.name,
      quantity: `${Number(quantity.toFixed(3)).toLocaleString("hu-HU")} ${product.unit}`,
      priceMin: Math.round(product.priceMin * quantity),
      priceMax: Math.round(product.priceMax * quantity),
      priceStatus: "verified",
      source: "Árnyom – GVH Árfigyelő napi adat",
      checked: false
    }));

    return Response.json({
      plan: parsed.plan.map(d => ({ ...d, day: dayName })),
      shopping,
      priceDate: new Date().toISOString().slice(0, 10),
      catalogCount: catalog.length,
      priceSource: "Árnyom / GVH Árfigyelő",
      budgetNote: "A becslés a Lidl-lánc jelentett minimum- és maximumáraiból számol; nem garantálja a helyi üzlet konkrét polcárát vagy készletét."
    });

  } catch (error) {
    const message = error?.name === "AbortError"
      ? "A napi menü generálása túllépte a 25 másodpercet. Próbáld újra."
      : (error?.message || "Ismeretlen hiba történt.");

    return Response.json({ error: message }, { status: 500 });
  }
}
