// Live prijzen van de Master-module (Kalshi <-> predict.fun) voor de grafiek. De server praat http, de site https.
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const r = await fetch("http://142.93.39.46:8080/master.json", { cache: "no-store", signal: AbortSignal.timeout(4000) });
    if (!r.ok) return Response.json({ error: `server ${r.status}` }, { status: 502 });
    const j = await r.json();
    return Response.json({ updated: j.updated, line: j.live?.line ?? 0.9, series: j.live?.series ?? {} }, { headers: { "cache-control": "no-store" } });
  } catch {
    return Response.json({ error: "server onbereikbaar" }, { status: 502 });
  }
}
