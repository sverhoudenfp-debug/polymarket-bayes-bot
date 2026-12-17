// Doorgeefluik voor Bot 3 (HFT op predict.fun, papiertest): de server praat http, de site https.
// Geeft alleen het Bot 3-deel van polytutor.json door.
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const r = await fetch("http://142.93.39.46:8080/polytutor.json", { cache: "no-store", signal: AbortSignal.timeout(4000) });
    if (!r.ok) return Response.json({ error: `server ${r.status}` }, { status: 502 });
    const d = (await r.json()) as { updated?: number; hftpf?: unknown };
    return Response.json({ updated: d.updated ?? null, bot: d.hftpf ?? null }, { headers: { "cache-control": "no-store" } });
  } catch {
    return Response.json({ error: "server onbereikbaar" }, { status: 502 });
  }
}
