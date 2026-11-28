// Telegram-meldingen. De chat wordt automatisch gevonden zodra jij de bot één bericht hebt gestuurd.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export { esc };

async function chatId(db: SupabaseClient, token: string): Promise<string | null> {
  const { data } = await db.from("pm_private").select("value").eq("key", "telegram_chat_id").maybeSingle();
  if (data?.value) return data.value;
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/getUpdates?limit=20`);
    const j = await r.json();
    const updates = (j?.result ?? []) as { message?: { chat?: { id?: number } } }[];
    const id = updates.map((u) => u.message?.chat?.id).filter(Boolean).pop();
    if (!id) return null;
    await db.from("pm_private").upsert({ key: "telegram_chat_id", value: String(id) });
    await send(token, String(id),
      "🤖 <b>BYTE is verbonden!</b>\nJe krijgt hier een melding bij elke trade, bij rekenfouten tussen markten, en elke dag een overzicht.");
    return String(id);
  } catch {
    return null;
  }
}

async function send(token: string, chat: string, html: string) {
  const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chat, text: html.slice(0, 3900), parse_mode: "HTML", disable_web_page_preview: true }),
  });
  if (!r.ok) throw new Error(`Telegram ${r.status}: ${(await r.text()).slice(0, 200)}`);
}

/** Reden waarom de laatste melding niet is verstuurd (voor het logboek). */
export let lastNotifyError = "";

/** Stuurt een Telegram-bericht (HTML). Doet niets als Telegram (nog) niet is ingesteld. */
export async function notify(db: SupabaseClient, enabled: boolean, html: string): Promise<boolean> {
  const token = Deno.env.get("TELEGRAM_BOT_TOKEN");
  if (!enabled) { lastNotifyError = "Telegram staat uit in de instellingen"; return false; }
  if (!token) { lastNotifyError = "secret TELEGRAM_BOT_TOKEN ontbreekt in deze functie"; return false; }
  try {
    const chat = await chatId(db, token);
    if (!chat) { lastNotifyError = "chat niet gevonden"; return false; }
    await send(token, chat, html);
    lastNotifyError = "";
    return true;
  } catch (e) {
    lastNotifyError = String(e).slice(0, 200);
    return false;
  }
}
