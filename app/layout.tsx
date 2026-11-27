import "./globals.css";
import type { ReactNode } from "react";

export const metadata = { title: "Bayes Bot — Polymarket", description: "Paper-trading dashboard" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="nl">
      <body>{children}</body>
    </html>
  );
}
