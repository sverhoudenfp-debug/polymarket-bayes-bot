import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "@fontsource/chakra-petch/500.css";
import "@fontsource/chakra-petch/600.css";
import "@fontsource/chakra-petch/700.css";
import "./globals.css";
import type { ReactNode } from "react";

export const metadata = { title: "Strategie 6 · Commandocentrum", description: "Polymarket US ⇄ Kalshi · 15 min Up/Down · paper-trading" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="nl">
      <body>{children}</body>
    </html>
  );
}
