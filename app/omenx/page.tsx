// OmenX — alleen meekijken. Eenvoudige pagina met de cijfers van de afgelopen 24 uur en de laatste prijzen.
import OmxView from "./OmxView";

export const dynamic = "force-dynamic";
export const metadata = { title: "OmenX meekijken" };

export default function Page() {
  return <OmxView />;
}
