// De wiskunde uit het artikel: posterior odds = prior odds × likelihood ratio

const EPS = 0.01;

export function clampProb(p: number): number {
  return Math.min(1 - EPS, Math.max(EPS, p));
}

export function toOdds(p: number): number {
  const c = clampProb(p);
  return c / (1 - c);
}

export function fromOdds(o: number): number {
  return o / (1 + o);
}

/** Nieuwe kans na bewijs met een bepaalde likelihood ratio. */
export function bayesUpdate(prior: number, likelihoodRatio: number): number {
  const lr = Math.min(20, Math.max(0.05, likelihoodRatio));
  return clampProb(fromOdds(toOdds(prior) * lr));
}

/**
 * Kelly-fractie voor het kopen van een share op prijs `price`
 * als wij denken dat de kans `p` is. f = (p - price) / (1 - price)
 */
export function kelly(p: number, price: number): number {
  if (price <= 0 || price >= 1) return 0;
  return Math.max(0, (p - price) / (1 - price));
}
