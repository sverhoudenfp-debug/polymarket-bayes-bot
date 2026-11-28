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

