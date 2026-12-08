// Rekenkern voor cross-platform arbitrage. Puur rekenwerk, geen netwerk en geen AI,
// zodat alles los te testen is (zie tests/xmath.test.ts).
//
// Basisidee: koop hetzelfde AANTAL aandelen van twee uitkomsten die samen precies één keer $1 uitbetalen.
// Kost een paar (inclusief alle kosten) minder dan $1, dan is het verschil winst, wat er ook gebeurt.

export type Level = { price: number; size: number };

/** Kostenmodel van één platform voor één markt. 'unknown' = niet handelen. */
export type FeeModel =
  | { kind: "none"; label: string }
  | { kind: "polymarket"; rate: number; exponent: number }
  | { kind: "kalshi"; rate: number; multiplier: number }
  // Polymarket US (docs.polymarket.us/fees): fee = Θ × C × p × (1 − p) per order, op hele centen (bankiersafronding)
  | { kind: "pmus"; theta: number }
  // predict.fun (dev.predict.fun/trading/fees): fee = rateBps/10000 × min(p, 1 − p) × aandelen, bij KOPEN ingehouden in aandelen
  // (fee / p aandelen minder). Voorzichtig gewaardeerd: elk ingehouden aandeel telt als $1 → per aandeel rate × min(p, 1 − p) / p.
  | { kind: "predict"; rateBps: number }
  // OmenX (eigen API: takerFee 0,004 en winningCommissionRate 0,05): 0,4% van het orderbedrag + 5% van de winst als je wint.
  // Voorzichtig bij kopen: de 5% wordt meteen gerekend (alsof deze kant wint); verliest deze kant, dan komt die bij de uitslag terug.
  | { kind: "omenx"; taker: number; win: number }
  | { kind: "unknown"; reason: string };

/** Afronden op hele centen, "round half to even" (bankiersafronding), zoals Polymarket US. */
export function bankersCent(x: number): number {
  const v = Math.round(x * 1e8) / 1e6; // in centen, ruis weg
  const f = Math.floor(v), d = v - f;
  const c = Math.abs(d - 0.5) < 1e-9 ? (f % 2 === 0 ? f : f + 1) : Math.round(v);
  return c / 100;
}
/** Kosten van één hele order (alle niveaus samen) voor Polymarket US; andere platforms ongewijzigd. */
export function orderFeeTotal(model: FeeModel, fees: number): number {
  return model.kind === "pmus" ? bankersCent(fees) : fees;
}

const r5 = (x: number) => Math.round(x * 1e5) / 1e5;
const ceilCent = (x: number) => Math.ceil(x * 100 - 1e-9) / 100;

/**
 * Takerkosten voor `shares` aandelen tegen prijs `price`. Geeft null als de kosten onbekend zijn.
 * - Polymarket (docs.polymarket.com/trading/fees): fee = C × rate × p × (1 − p), afgerond op 5 decimalen.
 *   Alleen exponent 1 is gedocumenteerd; een andere exponent behandelen we als onbekend.
 * - Kalshi (kalshi.com/docs/kalshi-fee-schedule.pdf): fee = roundUp(M × 0.07 × C × P × (1 − P)) op hele centen.
 */
export function takerFee(model: FeeModel, shares: number, price: number): number | null {
  if (shares <= 0) return 0;
  switch (model.kind) {
    case "none": return 0;
    case "unknown": return null;
    case "polymarket":
      if (model.exponent !== 1) return null;
      return r5(shares * model.rate * price * (1 - price));
    case "kalshi":
      return ceilCent(model.multiplier * model.rate * shares * price * (1 - price));
    case "pmus": // exact; afronding gebeurt over de hele order (orderFeeTotal)
      return Math.round(model.theta * shares * price * (1 - price) * 1e8) / 1e8;
    case "predict":
      return r5(shares * (model.rateBps / 10000) * Math.min(price, 1 - price) / price);
    case "omenx":
      return r5(shares * (model.taker * price + model.win * (1 - price)));
  }
}

/** Kosten per aandeel zonder afronding (voor de marginale afweging per prijsniveau). */
export function unitFee(model: FeeModel, price: number): number | null {
  switch (model.kind) {
    case "none": return 0;
    case "unknown": return null;
    case "polymarket": return model.exponent === 1 ? model.rate * price * (1 - price) : null;
    case "kalshi": return model.multiplier * model.rate * price * (1 - price);
    case "pmus": return model.theta * price * (1 - price);
    case "predict": return (model.rateBps / 10000) * Math.min(price, 1 - price) / price;
    case "omenx": return model.taker * price + model.win * (1 - price);
  }
}

/** Neemt `qty` aandelen af van een lijst ask-niveaus (goedkoopste eerst). */
export function takeFromBook(levels: Level[], qty: number, fee: FeeModel) {
  let left = qty, cost = 0, fees = 0, worst = 0, filled = 0;
  let feesKnown = true;
  for (const l of levels) {
    if (left <= 1e-9) break;
    const q = Math.min(left, l.size);
    if (q <= 0) continue;
    cost += q * l.price;
    const f = takerFee(fee, q, l.price); // kosten per niveau (elke vulling is een aparte transactie: voorzichtig)
    if (f === null) feesKnown = false; else fees += f;
    worst = l.price;
    filled += q;
    left -= q;
  }
  fees = orderFeeTotal(fee, fees);
  return { filled, cost, fees, worst, avg: filled ? cost / filled : 0, feesKnown };
}

export type PlanInput = {
  a: Level[]; b: Level[];              // ask-niveaus voor kant A en kant B, goedkoopste eerst
  feeA: FeeModel; feeB: FeeModel;
  maxCombined: number;                 // bv. 0.97
  safety: number;                      // veiligheidsmarge per paar in $
  minProfitPerPair: number;            // bv. 0.02
  minRoi: number;                      // bv. 0.015
  maxUsd: number;                      // max investering voor deze groep
  minOrderA?: number; minOrderB?: number; // minimale ordergrootte (aandelen)
  maxSlippage?: number;                // stop met dieper kopen zodra een niveau meer dan dit boven de beste prijs ligt
};

export type Plan = {
  pairs: number;                       // aantal identieke aandelenparen
  avgA: number; avgB: number; bestA: number | null; bestB: number | null;
  worstA: number; worstB: number;
  costA: number; costB: number; feesA: number; feesB: number;
  totalCost: number; totalFees: number; safetyTotal: number;
  gross: number; net: number; netPerPair: number; roi: number;
  combinedAvg: number; combinedBest: number | null;
  slippagePerPair: number;
  feesKnown: boolean; feeProblem: string | null;
  availablePairs: number;              // paren beschikbaar ongeacht winst (diepte)
  profitable: boolean;                 // true = dit is het winstgevende plan; false = weergave voor min. aantal paren
};

const sum = (l: Level[]) => l.reduce((s, x) => s + x.size, 0);

/**
 * Loopt beide orderboeken tegelijk af en koopt paren zolang elk extra paar nog aan alle drempels voldoet
 * (gecombineerde prijs, winst per paar, ROI) en het budget het toelaat. Altijd gelijke aantallen aan beide kanten.
 */
export function planPairs(inp: PlanInput): Plan {
  const a = inp.a.filter((l) => l.size > 0 && l.price > 0 && l.price < 1).sort((x, y) => x.price - y.price);
  const b = inp.b.filter((l) => l.size > 0 && l.price > 0 && l.price < 1).sort((x, y) => x.price - y.price);
  const feeProblem = inp.feeA.kind === "unknown" ? `kosten kant A onbekend: ${inp.feeA.reason}`
    : inp.feeB.kind === "unknown" ? `kosten kant B onbekend: ${inp.feeB.reason}`
    : (unitFee(inp.feeA, 0.5) === null || unitFee(inp.feeB, 0.5) === null) ? "kostenformule wordt niet ondersteund" : null;
  const availablePairs = Math.floor(Math.min(sum(a), sum(b)));

  let pairs = 0;
  if (!feeProblem) {
    let i = 0, j = 0, ra = a[0]?.size ?? 0, rb = b[0]?.size ?? 0, spent = 0;
    while (i < a.length && j < b.length) {
      const pa = a[i].price, pb = b[j].price;
      const fu = (unitFee(inp.feeA, pa) ?? 1) + (unitFee(inp.feeB, pb) ?? 1);
      const unitCost = pa + pb + fu;
      const unitNet = 1 - pa - pb - fu - inp.safety;
      const ok = pa + pb <= inp.maxCombined + 1e-12 && unitNet >= inp.minProfitPerPair - 1e-12 &&
        unitNet / unitCost >= inp.minRoi - 1e-12;
      if (!ok) break; // prijzen worden alleen maar duurder: verder zoeken heeft geen zin
      // Niet zo diep in het boek dat de slippage-regel het hele plan zou afkeuren: dan liever minder paren.
      // (Voorheen kocht het plan tot het budget op was en keurde de slippage-regel daarna ALLES af.)
      if (inp.maxSlippage !== undefined && (pa - a[0].price) + (pb - b[0].price) > inp.maxSlippage + 1e-12) break;
      let q = Math.min(ra, rb);
      const budgetLeft = inp.maxUsd - spent;
      if (budgetLeft <= 0) break;
      q = Math.min(q, budgetLeft / unitCost);
      pairs += q; spent += q * unitCost;
      ra -= q; rb -= q;
      if (ra <= 1e-9) { i++; ra = a[i]?.size ?? 0; }
      if (rb <= 1e-9) { j++; rb = b[j]?.size ?? 0; }
      if (q < 1e-9) break;
    }
  }
  pairs = Math.floor(pairs + 1e-9); // hele aandelen, aan beide kanten gelijk
  const minOrder = Math.max(inp.minOrderA ?? 0, inp.minOrderB ?? 0);
  if (pairs < minOrder) pairs = 0;

  const profitable = pairs > 0;
  // geen winstgevend plan? dan tonen we de cijfers voor een klein, representatief aantal paren
  const n = profitable ? pairs : Math.min(Math.max(1, minOrder || 1), Math.max(0, availablePairs));
  const ta = takeFromBook(a, n, inp.feeA), tb = takeFromBook(b, n, inp.feeB);
  const totalCost = ta.cost + tb.cost, totalFees = ta.fees + tb.fees;
  const safetyTotal = inp.safety * n;
  const gross = n - totalCost;
  const net = gross - totalFees - safetyTotal;
  const bestA = a[0]?.price ?? null, bestB = b[0]?.price ?? null;
  return {
    pairs: profitable ? pairs : 0,
    avgA: ta.avg, avgB: tb.avg, bestA, bestB, worstA: ta.worst, worstB: tb.worst,
    costA: ta.cost, costB: tb.cost, feesA: ta.fees, feesB: tb.fees,
    totalCost, totalFees, safetyTotal, gross, net,
    netPerPair: n ? net / n : 0, roi: totalCost + totalFees > 0 ? net / (totalCost + totalFees) : 0,
    combinedAvg: n ? totalCost / n : 0, combinedBest: bestA !== null && bestB !== null ? bestA + bestB : null,
    slippagePerPair: n && bestA !== null && bestB !== null ? (ta.avg - bestA) + (tb.avg - bestB) : 0,
    feesKnown: !feeProblem && ta.feesKnown && tb.feesKnown, feeProblem, availablePairs, profitable,
  };
}

export type Rules = {
  maxCombined: number; minRoi: number; minProfitPerPair: number; minPairs: number;
  maxSlippage: number; maxPriceAgeSec: number; maxDeadlineDiffHours: number;
};
export type Context = {
  matchOk: boolean; matchNote?: string;
  priceAgeSec: number;
  apiOk: { polymarket: boolean; kalshi: boolean };
  deadlineDiffHours: number | null;
  legBDepthAtLimit: number;            // aandelen beschikbaar voor kant B tot (slechtste prijs + max slippage)
};

const usd = (x: number) => `$${x.toFixed(x < 1 ? 3 : 2)}`;
const pc = (x: number) => `${(x * 100).toFixed(2)}%`;

/** Alle afwijsredenen (leeg = goedgekeurd). Elke reden in gewone taal voor het dashboard. */
export function decide(p: Plan, r: Rules, c: Context): string[] {
  const out: string[] = [];
  if (!c.apiOk.polymarket) out.push("Polymarket niet bereikbaar");
  if (!c.apiOk.kalshi) out.push("Kalshi niet bereikbaar");
  if (!c.matchOk) out.push(`Koppeling niet volledig gevalideerd${c.matchNote ? ` (${c.matchNote})` : ""}`);
  if (c.deadlineDiffHours === null) out.push("Einddatum onbekend");
  else if (c.deadlineDiffHours > r.maxDeadlineDiffHours) out.push(`Einddatums verschillen ${c.deadlineDiffHours.toFixed(1)} uur`);
  if (c.priceAgeSec > r.maxPriceAgeSec) out.push(`Prijzen te oud (${Math.round(c.priceAgeSec)} s)`);
  if (!p.feesKnown) out.push(`Kosten onbekend${p.feeProblem ? ` (${p.feeProblem})` : ""}`);
  if (p.combinedBest === null) out.push("Geen aanbod aan één van beide kanten");
  else if (p.combinedBest > r.maxCombined + 1e-12) out.push(`Gecombineerde prijs ${usd(p.combinedBest)} boven max ${usd(r.maxCombined)}`);
  if (p.feesKnown && p.combinedBest !== null && p.combinedBest <= r.maxCombined) {
    if (!p.profitable) out.push("Na kosten, veiligheidsmarge en max. slippage blijft er geen winst over (te weinig aanbod tegen een winstgevende prijs)");
    else {
      if (p.net <= 0) out.push("Netto winst niet positief");
      if (p.roi < r.minRoi) out.push(`Netto ROI ${pc(p.roi)} onder minimum ${pc(r.minRoi)}`);
      if (p.netPerPair < r.minProfitPerPair) out.push(`Winst per paar ${usd(p.netPerPair)} onder minimum ${usd(r.minProfitPerPair)}`);
      if (p.pairs < r.minPairs) out.push(`Te weinig liquiditeit: ${p.pairs} paren (minimum ${r.minPairs})`);
      if (p.slippagePerPair > r.maxSlippage) out.push(`Slippage ${usd(p.slippagePerPair)} per paar boven max ${usd(r.maxSlippage)}`);
      if (c.legBDepthAtLimit < p.pairs) out.push("Tweede positie niet veilig uitvoerbaar (te weinig diepte bij kant B)");
    }
  }
  return out;
}

/**
 * Simuleert een Immediate-Or-Cancel-order: koopt tot `qty` aandelen tegen maximaal `limit`, de rest vervalt.
 * Gebruikt het echte (verse) orderboek.
 */
export function simulateIOC(levels: Level[], qty: number, limit: number, fee: FeeModel) {
  const usable = levels.filter((l) => l.price <= limit + 1e-12).sort((x, y) => x.price - y.price);
  const t = takeFromBook(usable, qty, fee);
  const filled = Math.floor(t.filled + 1e-9);
  const t2 = filled === t.filled ? t : takeFromBook(usable, filled, fee);
  return { filled, avg: t2.avg, cost: t2.cost, fees: t2.fees, feesKnown: t2.feesKnown };
}

/** Verkoopt `qty` aandelen tegen de biedingen (duurste eerst). Voor het terugdraaien van een ongedekte kant. */
export function simulateSell(bids: Level[], qty: number, fee: FeeModel) {
  const sorted = bids.filter((l) => l.size > 0).sort((x, y) => y.price - x.price);
  let left = qty, proceeds = 0, fees = 0, sold = 0;
  for (const l of sorted) {
    if (left <= 1e-9) break;
    const q = Math.min(left, l.size);
    proceeds += q * l.price;
    fees += takerFee(fee, q, l.price) ?? 0;
    sold += q; left -= q;
  }
  return { sold, proceeds, fees: orderFeeTotal(fee, fees) };
}

/** Uitbetaling per kant na de uitslag: wint de gekochte kant, dan $1 per aandeel. */
export function legPayout(side: "yes" | "no", result: "yes" | "no", shares: number) {
  return side === result ? shares : 0;
}
