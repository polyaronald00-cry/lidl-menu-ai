
export default async (req) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const apiKey = process.env.OPENAI_API_KEY;

  if (!apiKey) {
    return Response.json({
      error: "Hiányzik az OPENAI_API_KEY beállítás a Netlify oldal környezeti változói közül."
    }, { status: 503 });
  }

  try {
    const body = await req.json();

    const budget = Math.max(5000, Math.min(300000, Number(body.budget) || 25000));
    const people = Math.max(1, Math.min(12, Number(body.people) || 2));
    const days = Math.max(1, Math.min(7, Number(body.days) || 7));
    const mealsPerDay = Math.max(1, Math.min(5, Number(body.mealsPerDay) || 3));

    const prefs = {
      all: "mindenféle, változatos",
      meat: "többségében húsos",
      light: "könnyebb, zöldséges",
      cheap: "pénztárcabarát"
    };

    const priorities = {
      variety: "minél változatosabb fogások",
      quick: "gyorsan elkészíthető fogások",
      leftovers: "kevés főzés, többnapos adagok és tudatos maradékfelhasználás"
    };

    const prompt = `Készíts magyarországi Lidl-bevásárláshoz ${days} napos, naponta ${mealsPerDay} étkezéses menüt ${people} főre. Heti teljes keret: ${budget} HUF. Étkezési stílus: ${prefs[body.pref] || prefs.all}. Prioritás: ${priorities[body.priority] || priorities.variety}. Kerülendő: ${String(body.avoid || "nincs megadva").slice(0,300)}.
Legyenek változatos, hétköznapi, otthon elkészíthető ételek; használd fel több receptben ugyanazokat az alapanyagokat, kerüld a felesleges pazarlást. Az összes étkezésre és a bevásárlólistára is tervezz. A bevásárlólista tételes legyen, mennyiséggel, mértékegységgel és hozzávetőleges magyar Lidl árszintű összeggel forintban. Ne állítsd, hogy ezek élő Lidl-árak. Az összesített becsült listaérték lehetőleg ne haladja meg a keretet; ha nem tartható, jelezd.
Csak érvényes JSON-t adj vissza, Markdown és magyarázó szöveg nélkül, pontosan ezzel a szerkezettel:
{"plan":[{"day":"Hétfő","meals":[{"type":"Reggeli","name":"...","description":"...","instructions":"..."}]}],"shopping":[{"name":"...","quantity":"...","price":1234}],"estimatedTotal":12345,"budgetNote":"..."}
A plan pontosan ${days} napot tartalmazzon, minden nap pontosan ${mealsPerDay} étkezéssel. Az étkezések típusát a darabszámhoz igazítsd: 1 esetén főétkezés; 2 esetén reggeli és vacsora vagy ebéd és vacsora; 3 esetén reggeli, ebéd, vacsora; 4-5 esetén ezek mellett kisétkezések is. A shopping listában az ismétlődő hozzávalókat vond össze. Az árak egész számok legyenek.`;

    const r = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: "gpt-4.1-mini",
        input: prompt
      })
    });

    const result = await r.json();

    if (!r.ok) {
      return Response.json({
        error: result.error?.message || "Az AI szolgáltatás hibát jelzett."
      }, { status: r.status });
    }

    const output = (result.output || [])
      .flatMap(x => x.content || [])
      .find(x => x.type === "output_text")?.text || result.output_text;

    if (!output) throw new Error("Az AI nem adott vissza értelmezhető választ.");

    const cleaned = output
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "");

    const parsed = JSON.parse(cleaned);

    if (
      !Array.isArray(parsed.plan) ||
      parsed.plan.length !== days ||
      !Array.isArray(parsed.shopping) ||
      parsed.plan.some(d => !Array.isArray(d.meals) || d.meals.length !== mealsPerDay)
    ) {
      throw new Error("Az AI válasza nem a kért nap- vagy étkezésszámot tartalmazta. Próbáld újra.");
    }

    return Response.json({
      plan: parsed.plan,
      shopping: parsed.shopping,
      estimatedTotal: parsed.estimatedTotal,
      budgetNote: parsed.budgetNote
    });

  } catch (e) {
    return Response.json({
      error: e.message || "Ismeretlen hiba történt."
    }, { status: 500 });
  }
};
