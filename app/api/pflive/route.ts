// Doorgeefluik voor de live prijzen van strategie 10+ (de server praat http, de site https).
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const r = await fetch("http://142.93.39.46:8080/pf_live.json", { cache: "no-store", signal: AbortSignal.timeout(4000) });
    if (!r.ok) return Response.json({ error: `server ${r.status}` }, { status: 502 });
    return new Response(await r.text(), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
  } catch {
    return Response.json({ error: "server onbereikbaar" }, { status: 502 });
  }
}
