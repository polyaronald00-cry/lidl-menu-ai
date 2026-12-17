export default async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return Response.json({ error: "Hiányzik az OPENAI_API_KEY beállítás a Netlify környezeti változói közül." }, { status: 503 });

  try {
    const body = await req.json();
    const budget = Math.max(1000, Math.min(300000, Number(body.budget) || 25000));
    const people = Math.max(1, Math.min(12, Number(body.people) || 2));
    const mealsPerDay = Math.max(1, Math.min(5, Number(body.mealsPerDay) || 3));
    const dayName = String(body.dayName || "Hétfő").slice(0, 20);
    const prefs = { all: "változatos, vegyes étrend", meat: "többségében húsos ételek", light: "könnyebb, zöldséges ételek", cheap: "pénztárcabarát ételek" };
    const priorities = { variety: "változatosság", quick: "gyors elkészíthetőség", leftovers: "alapanyagok újrafelhasználása és maradékmentés" };
    const prompt = `Készíts EGY NAPRA (${dayName}) Lidl-bevásárláshoz ${mealsPerDay} étkezést ${people} főre. Ennek a napnak a kerete ${budget} Ft. Stílus: ${prefs[body.pref] || prefs.all}. Szempont: ${priorities[body.priority] || priorities.variety}. Kerülendő: ${String(body.avoid || "nincs").slice(0, 160)}.
Legyen egyszerű, változatos, otthon elkészíthető. Az elkészítés rövid legyen. A bevásárlólistán csak ehhez a naphoz szükséges hozzávalók szerepeljenek, hozzávetőleges magyar Lidl árszintű becsült árral forintban; ezek nem élő árak. Csak JSON-t adj vissza, pontosan ezzel a szerkezettel: {"plan":[{"day":"${dayName}","meals":[{"type":"Reggeli","name":"...","description":"rövid leírás","instructions":"rövid elkészítés"}]}],"shopping":[{"name":"...","quantity":"...","price":1234}],"estimatedTotal":12345,"budgetNote":"rövid megjegyzés"}. Pontosan egy napot és pontosan ${mealsPerDay} étkezést adj. ${mealsPerDay === 1 ? "Egy főétkezést." : mealsPerDay === 2 ? "Reggelit és vacsorát." : mealsPerDay === 3 ? "Reggelit, ebédet és vacsorát." : "Reggelit, ebédet, vacsorát és kisétkezéseket."} Az árak egész számok legyenek.`;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25000);
    let response;
    try {
      response = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` },
        body: JSON.stringify({ model: "gpt-4.1-mini", input: prompt, max_output_tokens: 2200, text: { format: { type: "json_object" } } })
      });
    } finally { clearTimeout(timeout); }

    const raw = await response.text();
    let result;
    try { result = JSON.parse(raw); }
    catch { return Response.json({ error: `Az AI nem JSON-választ adott (HTTP ${response.status}).` }, { status: 502 }); }
    if (!response.ok) return Response.json({ error: result.error?.message || `AI hiba (HTTP ${response.status}).` }, { status: response.status });
    const output = (result.output || []).flatMap(x => x.content || []).find(x => x.type === "output_text")?.text || result.output_text;
    if (!output) return Response.json({ error: "Az AI üres választ adott." }, { status: 502 });
    const parsed = JSON.parse(output);
    if (!Array.isArray(parsed.plan) || parsed.plan.length !== 1 || !Array.isArray(parsed.plan[0].meals) || parsed.plan[0].meals.length !== mealsPerDay || !Array.isArray(parsed.shopping)) {
      return Response.json({ error: "Az AI válasza hiányos volt. Próbáld újra ezt a napot." }, { status: 502 });
    }
    parsed.plan[0].day = dayName;
    return Response.json({ plan: parsed.plan, shopping: parsed.shopping, estimatedTotal: Number(parsed.estimatedTotal) || 0, budgetNote: parsed.budgetNote || "Az árak becslések, nem élő bolti árak." });
  } catch (error) {
    const message = error?.name === "AbortError" ? "Egy napi menü elkészítése túllépte a 25 másodpercet. Próbáld újra." : (error?.message || "Ismeretlen hiba történt.");
    return Response.json({ error: message }, { status: 500 });
  }
};
