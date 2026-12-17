
export default async (req) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    return Response.json(
      { error: "Hiányzik az OPENAI_API_KEY beállítás." },
      { status: 503 }
    );
  }

  try {
    const body = await req.json();

    const budget = Math.max(1000, Math.min(300000, Number(body.budget) || 25000));
    const people = Math.max(1, Math.min(12, Number(body.people) || 2));
    const mealsPerDay = Math.max(1, Math.min(5, Number(body.mealsPerDay) || 3));
    const dayName = String(body.dayName || "Hétfő").slice(0, 20);

    // Kizárólag a weboldaltól kapott ellenőrzött árlista használható.
    const today = new Date().toISOString().slice(0, 10);
    const verifiedPrices = Array.isArray(body.verifiedPrices)
      ? body.verifiedPrices.filter(item =>
          item &&
          typeof item.id === "string" &&
          typeof item.name === "string" &&
          Number.isFinite(Number(item.price)) &&
          Number(item.price) > 0 &&
          typeof item.unit === "string" &&
          item.source &&
          (!item.validFrom || item.validFrom <= today) &&
          (!item.validTo || item.validTo >= today)
        )
      : [];

    if (verifiedPrices.length === 0) {
      return Response.json({
        error: "Nincs átadott, érvényes ellenőrzött Lidl árlista. Becsült árakat nem használunk. Először tölts fel aktuális árlistát."
      }, { status: 400 });
    }

    const catalog = verifiedPrices.map(item => ({
      id: item.id,
      name: item.name,
      price: Number(item.price),
      unit: item.unit
    }));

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

    const prompt = `
Készíts egy napi Lidl menüt ${people} főre, ${mealsPerDay} étkezéssel.
Nap: ${dayName}
Költségkeret: ${budget} Ft.
Étrend: ${prefs[body.pref] || prefs.all}.
Szempont: ${priorities[body.priority] || priorities.variety}.
Kerülendő: ${String(body.avoid || "nincs").slice(0, 160)}.

SZIGORÚ SZABÁLYOK:
Kizárólag az alábbi árkatalógusban szereplő termékeket használhatod.
Más alapanyagot nem adhatsz hozzá.
Ne találj ki terméket, árat vagy kiszerelést.
Minden bevásárlólistás tételhez add meg a katalógusbeli id-t.
A quantity értéke szám legyen, a quantityUnit pedig pontosan a katalógusbeli unit.
Az árakat ne számold ki, azt a program végzi.
Ha a katalógusból nem állítható össze megfelelő menü, adj vissza hibát a JSON válaszban.

ÁRKATALÓGUS:
${JSON.stringify(catalog)}

Csak JSON-t adj vissza ebben a szerkezetben:
{
  "plan": [{
    "day": "${dayName}",
    "meals": [{
      "type": "Reggeli",
      "name": "étel neve",
      "description": "rövid leírás",
      "instructions": "rövid elkészítés"
    }]
  }],
  "shopping": [{
    "catalogId": "katalógusbeli azonosító",
    "quantity": 1,
    "quantityUnit": "kg"
  }]
}

Pontosan egy napot és pontosan ${mealsPerDay} étkezést adj.
${mealsPerDay === 1 ? "Egy főétkezést." :
  mealsPerDay === 2 ? "Reggelit és vacsorát." :
  mealsPerDay === 3 ? "Reggelit, ebédet és vacsorát." :
  "Reggelit, ebédet, vacsorát és kisétkezéseket."}
`;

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
          max_output_tokens: 2200,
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
      return Response.json(
        { error: `Hibás AI-válasz (HTTP ${response.status}).` },
        { status: 502 }
      );
    }

    if (!response.ok) {
      return Response.json(
        { error: result.error?.message || `AI hiba (HTTP ${response.status}).` },
        { status: response.status }
      );
    }

    const output = (result.output || [])
      .flatMap(x => x.content || [])
      .find(x => x.type === "output_text")?.text || result.output_text;

    if (!output) {
      return Response.json({ error: "Az AI üres választ adott." }, { status: 502 });
    }

    const parsed = JSON.parse(output);

    if (
      !Array.isArray(parsed.plan) ||
      parsed.plan.length !== 1 ||
      !Array.isArray(parsed.plan[0].meals) ||
      parsed.plan[0].meals.length !== mealsPerDay ||
      !Array.isArray(parsed.shopping)
    ) {
      return Response.json({ error: "Hiányos menüterv érkezett." }, { status: 502 });
    }

    // Csak valóban létező katalógustételek fogadhatók el.
    const catalogMap = new Map(catalog.map(item => [item.id, item]));
    const shopping = [];

    for (const item of parsed.shopping) {
      const product = catalogMap.get(item.catalogId);
      const quantity = Number(item.quantity);

      if (
        !product ||
        !Number.isFinite(quantity) ||
        quantity <= 0 ||
        item.quantityUnit !== product.unit
      ) {
        return Response.json({
          error: "A menü olyan terméket vagy mennyiséget tartalmaz, amely nem egyezik az ellenőrzött árlistával. Kérlek, próbáld újra."
        }, { status: 502 });
      }

      shopping.push({
        name: product.name,
        quantity: `${quantity} ${product.unit}`,
        price: Math.round(product.price * quantity),
        verified: true,
        source: verifiedPrices.find(p => p.id === product.id).source
      });
    }

    const estimatedTotal = shopping.reduce((sum, item) => sum + item.price, 0);

    parsed.plan[0].day = dayName;

    return Response.json({
      plan: parsed.plan,
      shopping,
      estimatedTotal,
      budgetNote: "A végösszeg kizárólag az átadott, érvényes árkatalógus alapján készült. A bolti készlet és az esetleges helyi árkülönbség nem ellenőrzött."
    });

  } catch (error) {
    const message = error?.name === "AbortError"
      ? "A menü elkészítése túllépte a 25 másodpercet. Próbáld újra."
      : error?.message || "Ismeretlen hiba történt.";

    return Response.json({ error: message }, { status: 500 });
  }
};
