// Gedeelde AI-instructies en het nalopen van AI-antwoorden

export type Verdict = {
  relevant: boolean;
  priced_in: boolean;
  p_e_given_h: number;
  p_e_given_not_h: number;
  reasoning: string;
};

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? parseFloat(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : null;
};

export function cleanVerdict(v: Record<string, unknown> | null): Verdict | null {
  if (!v) return null;
  const pH = num(v.p_e_given_h), pN = num(v.p_e_given_not_h);
  if (pH === null || pN === null) return null;
  return {
    relevant: Boolean(v.relevant),
    priced_in: Boolean(v.priced_in),
    p_e_given_h: Math.min(0.99, Math.max(0.01, pH)),
    p_e_given_not_h: Math.min(0.99, Math.max(0.01, pN)),
    reasoning: String(v.reasoning ?? "").slice(0, 1500),
  };
}

export const SYSTEM =
  "You are a calibrated Bayesian analyst for prediction markets. You estimate how strongly a piece of evidence " +
  "separates the world where a market resolves YES from the world where it resolves NO. Be conservative: most " +
  "headlines are noise (likelihood ratio near 1). Only claim strong evidence when it would be much more likely in one " +
  "world than the other. Reply with ONLY a JSON object.";

export const ASK = `Estimate:
- relevant: does this carry real information about how this market resolves?
- p_e_given_h: probability of seeing this evidence if the market WILL resolve YES
- p_e_given_not_h: probability of seeing this evidence if the market will resolve NO
- priced_in: has the market price clearly already moved to reflect this?
- reasoning: one or two short sentences.
Return JSON: {"relevant": bool, "p_e_given_h": number, "p_e_given_not_h": number, "priced_in": bool, "reasoning": string}`;
