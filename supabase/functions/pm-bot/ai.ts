// AI-aanroepen met kostenregistratie en een harde dagelijkse limiet in dollars
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";

// prijs per miljoen tokens [invoer, uitvoer]
const PRICES: Record<string, [number, number]> = {
  "claude-haiku-5-5": [0.10, 0.50],
  "claude-sonnet-5-5": [2, 10],
  "claude-opus-5-5": [4, 20],
};
const priceOf = (model: string): [number, number] => PRICES[model] ?? [4, 20]; // onbekend = voorzichtig duur rekenen

export function hasKey(): boolean {
  return !!Deno.env.get("ANTHROPIC_API_KEY");
}

export class Budget {
  spent = 0;
  deepSpent = 0;
  constructor(public daily: number, public deepShare: number) {}

  static async load(db: SupabaseClient, daily: number, deepShare: number): Promise<Budget> {
    const b = new Budget(daily, deepShare);
    // één opgetelde rij uit de database (losse rijen ophalen wordt afgekapt op 1000)
    const { data, error } = await db.from("pm_ai_today").select("spent, deep_spent").single();
    if (error || !data) {
      b.spent = daily; // bij twijfel: niets uitgeven
      return b;
    }
    b.spent = Number(data.spent);
    b.deepSpent = Number(data.deep_spent);
    return b;
  }
  left(): number { return this.daily - this.spent; }
  canSpend(estimate: number): boolean { return this.spent + estimate <= this.daily; }
  canDeep(estimate: number): boolean {
    return this.canSpend(estimate) && this.deepSpent + estimate <= this.daily * this.deepShare;
  }
}

export function estimateCost(model: string, inTok: number, outTok: number): number {
  const [pi, po] = priceOf(model);
  return (inTok * pi + outTok * po) / 1_000_000;
}

/** Roept Claude aan en geeft de JSON uit het antwoord terug. */
export async function askJson<T = Record<string, unknown>>(
  db: SupabaseClient, budget: Budget, opts: {
    model: string; purpose: string; system: string; prompt: string; maxTokens: number;
  },
): Promise<{ data: T | null; cost: number }> {
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) return { data: null, cost: 0 };

  const res = await fetch(ANTHROPIC_URL, {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: opts.model,
      max_tokens: opts.maxTokens,
      system: opts.system,
      messages: [{ role: "user", content: opts.prompt }],
    }),
  });
  if (!res.ok) throw new Error(`AI ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body = await res.json();

  const inTok = Number(body?.usage?.input_tokens ?? 0);
  const outTok = Number(body?.usage?.output_tokens ?? 0);
  const cost = estimateCost(opts.model, inTok, outTok);
  budget.spent += cost;
  if (opts.purpose === "deep") budget.deepSpent += cost;
  await db.from("pm_ai_usage").insert({
    model: opts.model, purpose: opts.purpose, input_tokens: inTok, output_tokens: outTok,
    cost_usd: Math.round(cost * 1_000_000) / 1_000_000,
  });

  const text: string = (body?.content ?? []).map((c: { text?: string }) => c.text ?? "").join("");
  const match = text.match(/[\[{][\s\S]*[\]}]/);
  if (!match) return { data: null, cost };
  try {
    return { data: JSON.parse(match[0]) as T, cost };
  } catch {
    return { data: null, cost };
  }
}
