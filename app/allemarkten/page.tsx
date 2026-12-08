// Strategie 12 en 13 (TEST): alle markten behalve crypto en sport, die binnen 48 uur sluiten.
//   12 = Polymarket ↔ Kalshi (koppelen met AI-controle) · 13 = Polymarket ↔ predict.fun (koppeling door predict.fun zelf).
import AllView from "./AllView";

export const dynamic = "force-dynamic";
export const metadata = { title: "Test · Alle markten (strategie 12 en 13)" };

export default function Page() {
  return <AllView />;
}
