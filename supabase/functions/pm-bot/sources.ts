// Nieuwsbronnen: Google News, Bing News, Hacker News + crypto-koersen + artikeltekst

export type NewsItem = {
  title: string;
  url: string;
  source: string | null;
  source_type: "google" | "bing" | "hn";
  published_at: string | null;
  snippet: string | null;
};

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

async function get(url: string, ms = 8000, accept = "*/*"): Promise<Response | null> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { headers: { "user-agent": UA, accept }, signal: ctrl.signal });
    return r.ok ? r : null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

export function decode(s: string): string {
  return s
    .replace(/<!\[CDATA\[(.*?)\]\]>/gs, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, " ")
    .trim();
}

/** Sleutel om dezelfde kop uit verschillende bronnen als één bericht te zien. */
export function titleKey(title: string): string {
  return title
    .replace(/\s+[-–|]\s+[^-–|]{2,40}$/, "") // " - The Guardian" eraf
    .toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
}

function parseRss(xml: string) {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => {
    const it = m[1];
    const tag = (t: string) => it.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`))?.[1] ?? "";
    return {
      title: decode(tag("title")),
      link: decode(tag("link")),
      desc: decode(tag("description")).slice(0, 400),
      pub: decode(tag("pubDate")),
      source: decode(tag("source")) || decode(tag("News:Source")) || null,
    };
  });
}

const iso = (s: string) => {
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d.toISOString();
};

export async function googleNews(query: string, window = "1d", max = 10): Promise<NewsItem[]> {
  const r = await get(`https://news.google.com/rss/search?q=${encodeURIComponent(`${query} when:${window}`)}&hl=en-US&gl=US&ceid=US:en`);
  if (!r) return [];
  return parseRss(await r.text()).slice(0, max).filter((i) => i.title && i.link).map((i) => ({
    title: i.title, url: i.link, source: i.source, source_type: "google", published_at: iso(i.pub), snippet: null,
  }));
}

export async function bingNews(query: string): Promise<NewsItem[]> {
  const r = await get(`https://www.bing.com/news/search?q=${encodeURIComponent(query)}&format=rss&qft=sortbydate%3d%221%22&setmkt=en-US&setlang=en-US`);
  if (!r) return [];
  return parseRss(await r.text()).slice(0, 10).filter((i) => i.title && i.link).map((i) => {
    let url = i.link;
    try {
      const real = new URL(i.link).searchParams.get("url");
      if (real) url = real;
    } catch { /* laat zo */ }
    return { title: i.title, url, source: i.source, source_type: "bing", published_at: iso(i.pub), snippet: i.desc || null };
  });
}

/** Hacker News (via Algolia): sterk voor tech-, crypto- en economienieuws. Reddit blokkeert serververkeer. */
export async function hackerNews(query: string): Promise<NewsItem[]> {
  const since = Math.floor(Date.now() / 1000) - 24 * 3600;
  const r = await get(
    `https://hn.algolia.com/api/v1/search_by_date?query=${encodeURIComponent(query)}&tags=story&numericFilters=created_at_i>${since}&hitsPerPage=10`,
    8000, "application/json",
  );
  if (!r) return [];
  try {
    const j = await r.json();
    return (j?.hits ?? [])
      .filter((h: Record<string, unknown>) => h.title && Number(h.points ?? 0) >= 3)
      .map((h: Record<string, unknown>) => {
        const url = (h.url as string) || `https://news.ycombinator.com/item?id=${h.objectID}`;
        let host = "Hacker News";
        try { host = `HN · ${new URL(url).hostname.replace(/^www\./, "")}`; } catch { /* laat zo */ }
        return {
          title: String(h.title), url, source: host, source_type: "hn" as const,
          published_at: h.created_at ? String(h.created_at) : null, snippet: null,
        };
      });
  } catch {
    return [];
  }
}

/** Haalt de leesbare tekst van een artikel op (voor de diepe analyse). */
export async function articleText(url: string): Promise<string | null> {
  if (url.includes("news.google.com")) return null; // Google-links zijn omleidingen die niet goed te lezen zijn
  if (url.includes("reddit.com")) {
    const r = await get(url.replace(/\/?$/, "/.json"), 8000, "application/json");
    if (!r) return null;
    try {
      const j = await r.json();
      const post = j?.[0]?.data?.children?.[0]?.data;
      const comments = (j?.[1]?.data?.children ?? []).slice(0, 8)
        .map((c: { data: { body?: string; score?: number } }) => `- (${c.data.score ?? 0}) ${String(c.data.body ?? "").slice(0, 300)}`);
      return `${post?.title ?? ""}\n${String(post?.selftext ?? "").slice(0, 2500)}\nTop comments:\n${comments.join("\n")}`.slice(0, 6000);
    } catch {
      return null;
    }
  }
  const r = await get(url, 8000, "text/html");
  if (!r) return null;
  const html = (await r.text()).slice(0, 600_000);
  const paras = [...html.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)]
    .map((m) => decode(m[1])).filter((p) => p.length > 60);
  const text = paras.join("\n").slice(0, 6000);
  return text.length > 300 ? text : null;
}

/** Actuele koers als extra bewijs voor crypto-markten. */
export async function cryptoContext(question: string): Promise<string | null> {
  const q = question.toLowerCase();
  const pairs: [RegExp, string][] = [
    [/\b(bitcoin|btc)\b/, "BTC-USD"], [/\b(ethereum|eth)\b/, "ETH-USD"],
    [/\b(solana|sol)\b/, "SOL-USD"], [/\b(xrp|ripple)\b/, "XRP-USD"], [/\b(dogecoin|doge)\b/, "DOGE-USD"],
  ];
  const hit = pairs.find(([re]) => re.test(q));
  if (!hit) return null;
  const r = await get(`https://api.exchange.coinbase.com/products/${hit[1]}/stats`, 6000, "application/json");
  if (!r) return null;
  try {
    const s = await r.json();
    const last = Number(s.last), open = Number(s.open), high = Number(s.high), low = Number(s.low);
    if (!Number.isFinite(last)) return null;
    const ch = open ? ((last - open) / open) * 100 : 0;
    return `${hit[1]} spot price now: $${last.toLocaleString("en-US")} (24h change ${ch.toFixed(1)}%, 24h high $${high.toLocaleString("en-US")}, low $${low.toLocaleString("en-US")})`;
  } catch {
    return null;
  }
}
