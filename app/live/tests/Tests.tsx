"use client";
import Link from "next/link";
import { useNow } from "../../Bot3";
import Nieuw, { type LabDoc } from "../Nieuw";
import Toegang, { Kop, usePoll } from "../Toegang";

export default function Tests() { return <Toegang>{(code, reject, lock) => <Bord code={code} reject={reject} lock={lock} />}</Toegang>; }

function Bord({ code, reject, lock }: { code: string; reject: () => void; lock: () => void }) {
  const { d, err } = usePoll<{ ok: boolean; age?: number | null; lab?: LabDoc | null }>("pf_live_get", code, reject), now = useNow(1000), lab = d?.lab ?? null, vers = !!lab && !!now && now / 1000 - lab.t < 180;
  return (
    <>
      <Kop titel="Testen en Telegram-bot" sub="Strategieën met nepgeld, los van het live-dashboard" live={{ ok: vers, t: vers ? "Loopt" : lab ? "Staat stil" : err ? "Geen verbinding" : "Laden" }} now={now} lock={lock}>
        <Link href="/live" className="cx-btn">Terug naar live</Link>
      </Kop>
      {lab ? <Nieuw d={lab} now={now} /> : <section className="cx-card cx-in"><p className="b3-muted">{err ? "De gegevens kunnen niet opgehaald worden. Dit wordt vanzelf opnieuw geprobeerd." : "Gegevens laden…"}</p></section>}
    </>
  );
}
