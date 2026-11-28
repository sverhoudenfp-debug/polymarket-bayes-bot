// Houdt bij wat de agent op dit moment doet, zodat je het live kunt volgen op het dashboard
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

export type Kind = "info" | "search" | "news" | "check" | "deep" | "trade" | "learn" | "backtest" | "error" | "arb" | "jump" | "xarb";

export class Agent {
  constructor(private db: SupabaseClient, public job: string) {}

  async start(step: string) {
    await this.db.from("pm_status").update({
      busy: true, job: this.job, step, started_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    }).eq("id", 1);
  }

  async step(step: string) {
    await this.db.from("pm_status").update({ busy: true, job: this.job, step, updated_at: new Date().toISOString() }).eq("id", 1);
  }

  async log(kind: Kind, text: string, extra: { market_id?: string; url?: string } = {}) {
    await this.db.from("pm_activity").insert({ job: this.job, kind, text: text.slice(0, 500), ...extra });
  }

  async done() {
    await this.db.from("pm_status").update({ busy: false, step: null, updated_at: new Date().toISOString() }).eq("id", 1);
  }
}

export const short = (s: string, n = 70) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
export const pct = (p: number) => `${(p * 100).toFixed(1)}%`;
