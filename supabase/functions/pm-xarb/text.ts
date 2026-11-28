// Tekst normaliseren voor het koppelen van markten (geen netwerk, geen AI).
const STOP = new Set(("a an the of to in on at by for and or if is be will won wins win does do did has have " +
  "this that market resolve resolves resolved yes no than any its it as with from after before during between " +
  "who what which when where how more less above below over under least most reach hit end date time et pm am " +
  "et utc eastern contract outcome event per being been are was were not otherwise according official source " +
  "data first final result results value price close closing day days week month year").split(/\s+/));

const SYN: [RegExp, string][] = [
  [/\bbitcoin\b/g, "btc"], [/\bethereum\b/g, "eth"], [/\bether\b/g, "eth"], [/\bsolana\b/g, "sol"],
  [/\bripple\b/g, "xrp"], [/\bdogecoin\b/g, "doge"], [/\bfederal reserve\b/g, "fed"], [/\bfomc\b/g, "fed"],
  [/\binterest rates?\b/g, "rate"], [/\bu\.s\.a?\.?/g, "us"], [/\bunited states\b/g, "us"],
  [/\bbasis points?\b/g, "bps"], [/\bbp\b/g, "bps"], [/\bs&p ?500\b/g, "spx"], [/\bnasdaq[- ]?100\b/g, "ndx"],
  [/\bdonald trump\b/g, "trump"], [/\bpresident trump\b/g, "trump"],
  [/\b(decrease|lower|reduce|cuts)\b/g, "cut"], [/\b(increase|raise|hikes)\b/g, "hike"],
  [/\bjanuary\b/g, "jan"], [/\bfebruary\b/g, "feb"], [/\bmarch\b/g, "mar"], [/\bapril\b/g, "apr"], [/\bjune\b/g, "jun"],
  [/\bjuly\b/g, "jul"], [/\baugust\b/g, "aug"], [/\bseptember\b/g, "sep"], [/\bsept\b/g, "sep"], [/\boctober\b/g, "oct"],
  [/\bnovember\b/g, "nov"], [/\bdecember\b/g, "dec"],
];

export function norm(s: string): string {
  let x = ` ${s.toLowerCase()} `;
  for (const [re, to] of SYN) x = x.replace(re, to);
  return x;
}

export function tokensOf(s: string): string[] {
  return [...new Set(norm(s).replace(/[^a-z0-9 ]/g, " ").split(/\s+/)
    .filter((t) => t.length >= 2 && !STOP.has(t) && !/^\d+$/.test(t)))];
}

/** Drempelachtige getallen: "$100,000", "100k", "4.25%", "60,500". Jaartallen en dagnummers tellen niet mee. */
export function numbersOf(s: string): number[] {
  const out: number[] = [];
  for (const m of s.toLowerCase().matchAll(/(\$)?\s?(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s?(k|m|b|%|bps)?/g)) {
    let v = parseFloat(m[2].replace(/,/g, ""));
    const unit = m[3];
    if (unit === "k") v *= 1e3; else if (unit === "m") v *= 1e6; else if (unit === "b") v *= 1e9;
    const money = !!m[1] || !!unit || m[2].includes(",") || m[2].includes(".");
    if (!money && (v <= 31 || (v >= 2020 && v <= 2040))) continue; // dag of jaartal
    if (Number.isFinite(v)) out.push(v);
  }
  return [...new Set(out)];
}
export const sameNum = (a: number, b: number) => Math.abs(a - b) <= Math.max(0.011, Math.abs(a) * 0.001);


// ---------------------------------------------------------------- gebeurtenisherkenning (geen AI)
// Elke markt krijgt een SOORT (wie wint, handicap, totaal, exacte score, toernooi, crypto-drempel, …) en een DATUM.
// Alleen markten van dezelfde soort op (ongeveer) dezelfde dag kunnen dezelfde gebeurtenis zijn.

export type MType =
  | "winner" | "spread" | "total" | "score" | "draw" | "half" | "tournament" | "advance" | "props"
  | "crypto_above" | "crypto_range" | "crypto_updown" | "crypto_updown15" | "weather" | "econ" | "politics" | "other";

const CRYPTO = /\b(bitcoin|btc|ethereum|eth|ether|solana|sol|xrp|ripple|doge|dogecoin|bnb|cardano|ada)\b/i;

/** Soort van een Polymarket-markt op basis van de vraag. */
export function pmType(question: string): MType {
  const q = question.toLowerCase();
  if (/^spread:|\bspread\b|\(\s*[-+]\d+(\.\d+)?\s*\)/.test(q)) return "spread";
  if (/\bo\/u\b|over\/under|\btotal (goals|points|runs|kills|maps|games|rounds)\b/.test(q)) return "total";
  if (/exact score|correct score/.test(q)) return "score";
  if (/end in a draw|\bdraw\b|\btie\b/.test(q)) return "draw";
  if (/1st half|first half|half[- ]?time|1h\b/.test(q)) return "half";
  if (/up or down/.test(q)) return "crypto_updown";
  if (/(highest|lowest|max|min)\w* temperature|°[cf]/.test(q)) return "weather";
  if (CRYPTO.test(q)) return /between|range|\bto\b \$?\d/.test(q) ? "crypto_range" : "crypto_above";
  if (/\b(reach|advance|qualify|make|progress)\b.*\b(stage|round|final|playoffs?|semi|quarter|knockout)/.test(q)) return "advance";
  if (/\bwin (on|game|match)\b|\bvs\.?\b|\bv\.\s/.test(q)) return "winner";
  if (/\bwin\b.*\b(major|cup|championship|tournament|league|title|series|open|world|trophy|masters|grand prix|bowl|award)\b|\bwinner of\b/.test(q)) return "tournament";
  if (/\b(fed|fomc|interest rates?|cpi|inflation|unemployment|gdp|payrolls?|jobs report|recession|rate (cut|hike))\b/.test(q)) return "econ";
  if (/\b(election|elected|president|nominee|nomination|senate|governor|mayor|prime minister|parliament|chancellor|primary|seats?)\b/.test(q)) return "politics";
  if (/\b(kills|aces|assists|rebounds|touchdowns|yards|strikeouts|home runs?|first (to|blood))\b/.test(q)) return "props";
  return "other";
}

/** Soort van een Kalshi-markt op basis van de series-ticker en titel (bv. KXLALIGAGAME = wie wint). */
export function kalshiType(ticker: string, title: string, sub: string): MType {
  const series = (ticker.split("-")[0] ?? "").toUpperCase();
  const t = `${title} ${sub}`.toLowerCase();
  if (/SPREAD$/.test(series) || /wins? by (over|more than)/.test(t)) return /1H|1ST|HALF/.test(series) || /1st half|the 1h/.test(t) ? "half" : "spread";
  if (/^KX(HIGH|LOW|TEMP)/.test(series) || /temperature|°/.test(t)) return "weather";
  if (/TOTAL$/.test(series) || /\btotal\b|over \d+(\.\d+)? (goals|points|runs|maps)/.test(t)) return "total";
  if (/SCORE$/.test(series) || /final score|wins \d+-\d+/.test(t)) return "score";
  if (/1H$|1H[A-Z]*$/.test(series) || /1st half/.test(t)) return "half";
  if (/TIE$|DRAW$/.test(series) || /\b(tie|draw)\b/.test(t)) return "draw";
  if (/15 ?min|next \d+ ?min/.test(t)) return "crypto_updown15";
  if (/up in next|price up|price down|up or down/.test(t)) return "crypto_updown";
  if (CRYPTO.test(t) || /^KX(BTC|ETH|SOL|XRP|DOGE)/.test(series)) return /\bto\b|range|between/.test(t) && !/above|below|or (above|below)/.test(t) ? "crypto_range" : "crypto_above";
  if (/\b(reach|advance|qualify|make)\b.*\b(stage|round|final|playoffs?|semi|quarter)/.test(t)) return "advance";
  if (/GAME$|MATCH$/.test(series) || /^\s*[^?]+ wins\s*$/.test(title.toLowerCase())) return "winner";
  if (/\bwin\b.*\?/.test(t) || /\bwinner\b|\bchampion/.test(t)) return "tournament";
  if (/^KX(FED|CPI|GDP|PAYROLL|U3|JOBS|INFL|RATE)/.test(series) || /\b(fed|fomc|cpi|inflation|unemployment|gdp|payrolls?)\b/.test(t)) return "econ";
  if (/election|president|nominee|senate|governor|mayor|prime minister|parliament|seats?/.test(t)) return "politics";
  return "other";
}

const MONTHS: Record<string, number> = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };

/** Datum van de gebeurtenis uit een Kalshi-ticker (bv. KXLALIGAGAME-26NOV29DEPBAR → 2026-11-29). */
export function kalshiEventDate(ticker: string): string | null {
  const m = ticker.toUpperCase().match(/-(\d{2})(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(\d{2})/);
  if (!m) return null;
  return `20${m[1]}-${String(MONTHS[m[2]]).padStart(2, "0")}-${m[3]}`;
}

/** Datum van de gebeurtenis uit een Polymarket-vraag ("on 2026-11-29", "on November 29"), anders null. */
export function pmEventDate(question: string, endDate: string | null): string | null {
  const iso = question.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const m = question.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})\b/i);
  if (m && endDate) {
    const y = new Date(endDate).getUTCFullYear();
    return `${y}-${String(MONTHS[m[1].toUpperCase()]).padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  }
  return null;
}
export const dayDiff = (a: string, b: string) => Math.abs(Date.parse(`${a}T12:00:00Z`) - Date.parse(`${b}T12:00:00Z`)) / 86400_000;

/** Ploegen/spelers uit een Polymarket-vraag: "A vs. B", "Will A win on …", of de uitkomsten bij teamnamen-markten. */
export function pmTeams(question: string, outcomeYes?: string | null, outcomeNo?: string | null): string[] {
  if (outcomeYes && outcomeNo && outcomeYes.toLowerCase() !== "yes") return [outcomeYes, outcomeNo];
  const body = question.replace(/^(?![^:]*\bvs\b)[^:]{0,40}:\s*/i, "").replace(/\(BO\d\).*$/i, "").replace(/\?$/, "");
  const vs = body.split(/\s+(?:vs\.?|v\.)\s+/i);
  if (vs.length === 2) return vs.map((x) => x.replace(/:\s*O\/U.*$/i, "").replace(/\s*-\s*.*$/, "").trim());
  const w = body.match(/^Will (.+?) win\b/i);
  return w ? [w[1]] : [];
}

/** Komt een ploeg/speler voor in een tekst? Minstens één onderscheidend woord moet overeenkomen. */
export function mentions(text: string, name: string): boolean {
  const generic = new Set(["fc", "cf", "sc", "ac", "afc", "cd", "fk", "sk", "club", "team", "united", "city", "the", "esports", "gaming", "academy", "de", "real"]);
  const tt = new Set(tokensOf(text));
  const nt = tokensOf(name).filter((t) => !generic.has(t));
  return nt.length > 0 && nt.some((t) => tt.has(t));
}

/** Sport volgens de Kalshi-regels ("… soccer game", "… cricket match"). */
export function kalshiSport(rules: string): string | null {
  const r = rules.toLowerCase();
  for (const [k, re] of [["soccer", /\bsoccer\b/], ["cricket", /\bcricket\b/], ["basketball", /\bbasketball\b/], ["hockey", /\bhockey\b/],
    ["baseball", /\bbaseball\b/], ["tennis", /\btennis\b/], ["american_football", /\bfootball (game|match)\b|\bnfl\b/], ["esports", /counter-strike|\bcs2\b|league of legends|dota|valorant/]] as const) {
    if (re.test(r)) return k;
  }
  return null;
}
/** Sport volgens de Polymarket-vraag + beschrijving (alleen als het duidelijk is). */
export function pmSport(text: string): string | null {
  const t = text.toLowerCase();
  if (/\b(premier league|la liga|serie a|bundesliga|ligue 1|eredivisie|eerste divisie|champions league|europa league|mls|super ?lig|superliga|first league|primeira liga|soccer)\b/.test(t) ||
    /\b(fc|cf|afc|ssc|sc|bc|calcio|1907|1945|1923)\b/.test(t)) return "soccer";
  if (/\b(cricket|t20|ipl|odi|test match)\b/.test(t)) return "cricket";
  if (/\b(nba|wnba|ncaab|basketball)\b/.test(t)) return "basketball";
  if (/\b(nhl|hockey)\b/.test(t)) return "hockey";
  if (/\b(mlb|baseball)\b/.test(t)) return "baseball";
  if (/\b(nfl|ncaaf|college football)\b/.test(t)) return "american_football";
  if (/\b(atp|wta|tennis|davis cup)\b/.test(t)) return "tennis";
  if (/counter-strike|\bcs2\b|\bpgl\b|\biem\b|blast|league of legends|dota|valorant/.test(t)) return "esports";
  return null;
}

/** Beide ploegen van de wedstrijd uit de Polymarket-beschrijving ("… game between FC Volendam and FC Eindhoven, originally …"). */
export function pmMatchTeams(description: string): string[] {
  const m = description.match(/\b(?:game|match) between (.+?) and (.+?)(?:,|\s+originally|\s+scheduled|\s+on\s)/i);
  return m ? [m[1].trim(), m[2].trim()] : [];
}
/** Beide ploegen uit de Kalshi-regels ("If X wins the A vs B professional … game"). */
export function kalshiMatchTeams(rules: string): string[] {
  const m = rules.match(/\bwins the (.+?) vs\.? (.+?) (?:professional|men's|women's|college|game|match)\b/i);
  return m ? [m[1].trim(), m[2].trim()] : [];
}
/** Deel van de woorden van `name` (zonder lidwoorden) dat in `text` voorkomt (0–1). */
export function tokenShare(text: string, name: string): number {
  const stop = new Set(["fc", "cf", "sc", "ac", "afc", "cd", "fk", "sk", "club", "the", "de"]);
  const tt = new Set(tokensOf(text));
  const nt = tokensOf(name).filter((t) => !stop.has(t));
  return nt.length ? nt.filter((t) => tt.has(t)).length / nt.length : 0;
}
