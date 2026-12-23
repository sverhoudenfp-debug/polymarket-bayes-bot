// Strategie 4 live (echt geld) op predict.fun en Polymarket. De pagina zelf is openbaar, de cijfers niet: die komen pas na een persoonlijke code.
import LiveBot from "./LiveBot";

export const metadata = { title: "Strategie 4 live", description: "Persoonlijk dashboard", robots: { index: false, follow: false } };

export default function Page() {
  return <LiveBot />;
}
