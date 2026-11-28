// Tests voor marktsoort-, datum- en ploegherkenning met ECHTE markten uit de database. Uitvoeren: npx tsx tests/text.test.ts
import assert from "node:assert/strict";
import { dayDiff, kalshiEventDate, kalshiType, mentions, pmEventDate, pmTeams, pmType } from "../supabase/functions/pm-xarb/text.ts";

let passed = 0; const out: string[] = [];
const t = (name: string, fn: () => void) => { try { fn(); passed++; out.push(`✓ ${name}`); } catch (e) { out.push(`✗ ${name}\n    ${(e as Error).message}`); } };

// ---- echte paren die de oude versie FOUT koppelde → nu andere soort/dag/ploeg
t("Barcelona wint ≠ exacte score 3-1 (andere soort)", () => {
  assert.equal(pmType("Will FC Barcelona win on 2026-11-29?"), "winner");
  assert.equal(kalshiType("KXLALIGASCORE-26NOV29DEPBAR-DEP1BAR3", "Final score FC Barcelona wins 3-1?", "FC Barcelona wins 3-1"), "score");
});
t("Barcelona wint = Kalshi 'Barcelona wins' (zelfde soort, zelfde dag)", () => {
  assert.equal(kalshiType("KXLALIGAGAME-26NOV29DEPBAR-BAR", "Barcelona wins", "Barcelona"), "winner");
  assert.equal(kalshiEventDate("KXLALIGAGAME-26NOV29DEPBAR-BAR"), "2026-11-29");
  assert.equal(pmEventDate("Will FC Barcelona win on 2026-11-29?", "2026-11-29T18:00:00Z"), "2026-11-29");
  assert.ok(mentions("Barcelona wins", "FC Barcelona"));
});
t("Barcelona (Ecuador, 28 nov) is een andere wedstrijd dan FC Barcelona (29 nov): datum verschilt 1 dag → poort/AI beslist", () => {
  assert.equal(kalshiEventDate("KXECULPGAME-26NOV28BSCSDA-BSC"), "2026-11-28");
  assert.equal(dayDiff("2026-11-28", "2026-11-29"), 1);
});
t("O/U 2.5 ≠ 'wint met meer dan 2.5 goals' (totaal vs handicap)", () => {
  assert.equal(pmType("POT Iraklis vs. Panaitolikos Agrinio: O/U 2.5"), "total");
  assert.equal(kalshiType("KXGSLSPREAD-26NOV28IRAPAN-IRA3", "POT Iraklis wins by more than 2.5 goals?", ""), "spread");
});
t("Gelijkspel ≠ 'wint met meer dan 30.5 punten'", () => {
  assert.equal(pmType("Will Moreirense FC vs. CD Santa Clara end in a draw?"), "draw");
  assert.equal(kalshiType("KXNCAAMBSPREAD-26NOV28SCU-SCU30", "Santa Clara wins by over 30.5 points", ""), "spread");
});
t("Spread Old Dominion ≠ Southern Miss wint", () => {
  assert.equal(pmType("Spread: Old Dominion (-7.5)"), "spread");
  assert.equal(kalshiType("KXNCAAWBGAME-26NOV28USMX-USM", "Southern Miss wins", "Southern Miss"), "winner");
});
t("Tulane vs South Florida (football) ≠ Penn St vs South Florida (basketbal): ploegcheck in de regels", () => {
  assert.deepEqual(pmTeams("Tulane vs. South Florida"), ["Tulane", "South Florida"]);
  assert.equal(mentions("South Florida wins If South Florida wins the Penn St. vs South Florida women's basketball game", "Tulane"), false);
});
t("ETH Up/Down per dag ≠ ETH 15 minuten", () => {
  assert.equal(pmType("Ethereum Up or Down on November 28?"), "crypto_updown");
  assert.equal(kalshiType("KXETH15M-26NOV281215-15", "ETH price up in next 15 mins?", "Target Price: $1,646.45"), "crypto_updown15");
});
t("ETH Up/Down ≠ ETH-prijsvak $1.645-1.649,99", () => {
  assert.equal(kalshiType("KXETH-26NOV2807-B1647", "Ethereum price at Nov 28, 2026 at 7am EST?", "$1,645 to 1,649.99"), "crypto_range");
});
t("Toernooiwinnaar wordt herkend aan beide kanten (PGL Major)", () => {
  assert.equal(pmType("Will Spirit Win the PGL Major Singapore 2026?"), "tournament");
  assert.equal(kalshiType("KXCS2-PGLSG26-TS", "Will Team Spirit win PGL Major Singapore?", "Team Spirit"), "tournament");
  assert.deepEqual(pmTeams("Will Spirit Win the PGL Major Singapore 2026?"), ["Spirit"]);
  assert.ok(mentions("Will Team Spirit win PGL Major Singapore? Team Spirit", "Spirit"));
  assert.equal(mentions("Will MOUZ win PGL Major Singapore? MOUZ", "Falcons"), false);
});
t("Esports-wedstrijd: ploegen uit 'Counter-Strike: A vs B (BO1) - …'", () => {
  assert.deepEqual(pmTeams("Counter-Strike: Natus Vincere vs Astralis (BO1) - PGL Major Singapore Stage 2"), ["Natus Vincere", "Astralis"]);
  assert.equal(pmType("Counter-Strike: Natus Vincere vs Astralis (BO1) - PGL Major Singapore Stage 2"), "winner");
  assert.equal(kalshiType("KXCS2GAME-26NOV281300NAVAST-NAV", "Natus Vincere wins", "Natus Vincere"), "winner");
});
t("O/U met 'vs' in de vraag: ploegen blijven behouden", () => {
  assert.deepEqual(pmTeams("Crystal Palace FC vs. Hull City AFC: O/U 2.5"), ["Crystal Palace FC", "Hull City AFC"]);
});
t("Weer: temperatuur-markten herkend", () => {
  assert.equal(pmType("Will the highest temperature in Wuhan be 20°C on November 29?"), "weather");
  assert.equal(kalshiType("KXHIGHLOU-26NOV28-T59", "Will the maximum temperature be >59° on Nov 28, 2026?", "60° or above"), "weather");
});
t("Crypto-drempel: Bitcoin boven bedrag aan beide kanten", () => {
  assert.equal(pmType("Will Bitcoin be above $72,000 on December 9?"), "crypto_above");
  assert.equal(kalshiType("KXBTCEVENT-09DEC261530-T7200000", "Will Bitcoin be above $72000 on Dec 9 at 3:30pm ET?", "Above $72000"), "crypto_above");
});
t("Economie en politiek", () => {
  assert.equal(pmType("Will the Fed decrease interest rates by 25 bps after the December 2026 meeting?"), "econ");
  assert.equal(kalshiType("KXFEDDECISION-26DEC-C25", "Fed decision in Dec 2026?", "Cut 25bps"), "econ");
  assert.equal(pmType("Will Alberto Núñez Feijóo be the next Prime Minister of Spain?"), "politics");
});
console.log(out.join("\n")); console.log(`\n${passed}/${out.length} geslaagd`);
if (passed !== out.length) process.exit(1);
