// Welke strategieën het commandocentrum kan tonen, en wat per strategie anders is (tabellen, munten, namen, kleuren).
import type { A } from "./useLive";

export type CoinInfo = { n: string; full: string; c: string; g: string; ang: number };
export const COIN_INFO: Record<A, Omit<CoinInfo, "ang">> = {
  btc: { n: "BTC", full: "Bitcoin", c: "#f7931a", g: "₿" },
  eth: { n: "ETH", full: "Ether", c: "#8c8cff", g: "Ξ" },
  sol: { n: "SOL", full: "Solana", c: "#2fe0a8", g: "◎" },
  xrp: { n: "XRP", full: "XRP", c: "#c9d3de", g: "✕" },
  bnb: { n: "BNB", full: "BNB", c: "#f3ba2f", g: "◆" },
};

export type Prof = {
  id: "6" | "10" | "4";
  /** tabelvoorvoegsel in de database (…_rounds, …_ticks, …_stats) */
  table: "pm_xu15" | "pm_xp" | "";
  venue: "us" | "pf";
  title: string;
  sub: string;
  core: string;
  coins: A[];
  coinMap: Record<string, CoinInfo>;
  /** vensters in minuten; de eerste is de standaard */
  tfs: (15 | 5)[];
  pm: string;
  k: string;
  kYes: string;
  kNo: string;
  fees: string;
  accent: string;
  /** strategie 10: combinatie blokkeren als de startprijzen te ver uit elkaar liggen (deel van de prijs) */
  gapRule: boolean;
  /** eigen teksten in het logboek; zonder deze gelden de standaardteksten (vaste winst, twee keer controleren) */
  idle?: string[];
  hitText?: string;
  goneText?: string;
};

const withAng = (coins: A[], ang: number[]) => Object.fromEntries(coins.map((a, i) => [a, { ...COIN_INFO[a], ang: ang[i] }])) as Record<string, CoinInfo>;

export const S6: Prof = {
  id: "6", table: "pm_xu15", venue: "us", title: "Strategie 6", sub: "Polymarket US ⇄ Kalshi · 15 min Up/Down · nep-geld", core: "S6",
  coins: ["btc", "eth", "sol", "xrp"], coinMap: withAng(["btc", "eth", "sol", "xrp"], [-2.36, -0.79, 0.79, 2.36]), tfs: [15],
  pm: "Polymarket US", k: "Kalshi", kYes: "Ja", kNo: "Nee", fees: "Polymarket US + Kalshi", accent: "#ff5fa2", gapRule: false,
};

export const S10: Prof = {
  id: "10", table: "pm_xp", venue: "pf", title: "Strategie 10", sub: "Polymarket ⇄ predict.fun · 5 + 15 min Up/Down · startprijs-regel · nep-geld", core: "S10",
  coins: ["btc", "eth", "bnb"], coinMap: withAng(["btc", "eth", "bnb"], [-1.5708, 0.5236, 2.618]), tfs: [5, 15],
  pm: "Polymarket", k: "predict.fun", kYes: "Omhoog", kNo: "Omlaag", fees: "Polymarket + predict.fun", accent: "#f0b90b", gapRule: true,
};

/** Strategie 4 met echt geld. Anders dan bij 6 en 10 is de winst hier NIET vast: heel soms verliezen beide kanten. */
export const S4: Prof = {
  id: "4", table: "", venue: "pf", title: "Strategie 4", sub: "Polymarket ⇄ predict.fun · 5 + 15 min Up/Down · echt geld", core: "S4",
  coins: ["btc", "eth", "bnb"], coinMap: withAng(["btc", "eth", "bnb"], [-1.5708, 0.5236, 2.618]), tfs: [5, 15],
  pm: "Polymarket", k: "predict.fun", kYes: "Up", kNo: "Down", fees: "Polymarket + predict.fun", accent: "#3ddc97", gapRule: true,
  hitText: "voordeel groot genoeg", goneText: "kans weer weg",
  idle: [
    "orderboeken van Polymarket en predict.fun ververst",
    "startprijzen van beide platforms vergeleken: alleen de veilige kant mag",
    "kosten van beide platforms meegerekend in de prijs per paar",
    "eerst predict.fun, daarna meteen de andere kant op Polymarket",
    "lukt de tweede koop niet, dan wordt de eerste terugverkocht",
    "laatste minuut van een ronde: niet meer kopen",
  ],
};

export const PROFS = { "6": S6, "10": S10 } as const;

/**
 * Strategie 10 — startprijs-regel met buffer (zelfde rekensom als de bot):
 * buffer = hoeveel de startprijzen in het voordeel van een combinatie uit elkaar liggen (deel van de prijs).
 * UP Polymarket + DOWN predict.fun → (predict.fun − Polymarket) ÷ Polymarket; DOWN + UP → andersom.
 */
export type PfCombo = "pm_up_k_no" | "pm_down_k_yes";
export function pfBuffer(combo: PfCombo, S: number | null | undefined, T: number | null | undefined, minBuffer: number) {
  const s = Number(S), t = Number(T);
  if (!(s > 0) || !(t > 0)) return { ok: false, usd: null as number | null, pct: null as number | null, need: null as number | null };
  const usd = combo === "pm_up_k_no" ? t - s : s - t;
  return { ok: usd / s >= minBuffer - 1e-12, usd, pct: usd / s, need: minBuffer * s };
}
export const PF_BUFFER_DEFAULT = 0.0002;
