"use client";
import type React from "react";
// Pixel-art agent "BYTE": een eigen ontwerp dat per activiteit een andere uitdrukking en attributen krijgt.

export type Mood = "idle" | "search" | "check" | "deep" | "trade" | "learn" | "backtest" | "error";

export const MOOD_INFO: Record<Mood, { label: string; color: string }> = {
  idle: { label: "rust uit", color: "#22d37a" },
  search: { label: "zoekt nieuws", color: "#4aa8ff" },
  check: { label: "denkt na", color: "#e6edf3" },
  deep: { label: "leest diep", color: "#a58bff" },
  trade: { label: "trade!", color: "#f5b83d" },
  learn: { label: "leert", color: "#22d37a" },
  backtest: { label: "kijkt terug", color: "#7fd1ff" },
  error: { label: "oeps", color: "#ff5c5c" },
};

const PALETTE: Record<string, string> = {
  o: "#050807", a: "#6b7785", g: "#26372e", G: "#3a5747", s: "#03100a", c: "#071510",
};

// 24 x 24 raster van het lichaam
const BODY = [
  "........................",
  "..........oaao..........",
  "..........oaao..........",
  ".....oooooooooooooo.....",
  "....oGGGGGGGGGGGGGGo....",
  "....oGssssssssssssgo....",
  "....oGssssssssssssgo....",
  "....oGssssssssssssgo....",
  "....oGssssssssssssgo....",
  "....oGssssssssssssgo....",
  "....oGssssssssssssgo....",
  "....oggggggggggggggo....",
  ".....oooooooooooooo.....",
  ".........oggggo.........",
  "....oooooooooooooooo....",
  "...ogGGGGGGGGGGGGGGgo...",
  "...ogGccccccccccccGgo...",
  "...ogGccccccccccccGgo...",
  "...ogGccccccccccccGgo...",
  "...ogGGGGGGGGGGGGGGgo...",
  "....oooooooooooooooo....",
  "......ogo......ogo......",
  ".....oooo......oooo.....",
  "........................",
];

/** Zet een pixel-raster om in rechthoeken (aaneengesloten pixels van dezelfde kleur worden één rect). */
function Pixels({ rows, palette, x = 0, y = 0 }: { rows: string[]; palette: Record<string, string>; x?: number; y?: number }) {
  const rects: React.ReactElement[] = [];
  rows.forEach((row, r) => {
    let c = 0;
    while (c < row.length) {
      const ch = row[c];
      if (ch === "." || !palette[ch]) { c++; continue; }
      let len = 1;
      while (row[c + len] === ch) len++;
      rects.push(<rect key={`${r}-${c}`} x={x + c} y={y + r} width={len} height={1} fill={palette[ch]} />);
      c += len;
    }
  });
  return <>{rects}</>;
}

const MAGNIFIER = [".ooo...", "o...o..", "o...o..", "o...o..", ".ooo...", "....oo.", ".....oo"];
const BULB = [".yyy.", "yyyyy", "yyyyy", "yyyyy", ".yyy.", ".mmm.", ".mmm."];
const CLOCK = [".ccccc.", "c..c..c", "c..c..c", "c..cc.c", "c.....c", "c.....c", ".ccccc."];
const COIN = [".aaa.", "aabaa", "abbba", "aabaa", ".aaa."];

export default function Robot({ mood }: { mood: Mood }) {
  const eye = MOOD_INFO[mood].color === "#e6edf3" ? "#e6edf3" : MOOD_INFO[mood].color;
  const ox = 8, oy = 3; // positie van het lichaam in het beeld
  const happy = mood === "trade";
  const sleepy = mood === "idle";
  const err = mood === "error";
  const armsUp = mood === "trade";

  return (
    <svg className={`robot mood-${mood}`} viewBox="0 0 40 28" shapeRendering="crispEdges" aria-label={`Agent: ${MOOD_INFO[mood].label}`}>
      {/* gloed onder de robot */}
      <ellipse cx={ox + 12} cy={oy + 23.4} rx="8" ry="0.9" fill={eye} opacity="0.18" className="shadow" />

      <g className="body-bob">
        {/* armen */}
        <g className={`arm arm-l ${armsUp ? "up" : ""}`} style={{ transformOrigin: `${ox + 3.5}px ${oy + 15.5}px` }}>
          <rect x={ox + 1} y={oy + 15} width="2" height="4" fill={PALETTE.o} />
          <rect x={ox + 1.5} y={oy + 15.5} width="1" height="3" fill={PALETTE.G} />
          <rect x={ox + 1} y={oy + 19} width="2" height="1" fill={PALETTE.a} />
        </g>
        <g className={`arm arm-r ${armsUp ? "up" : ""}`} style={{ transformOrigin: `${ox + 20.5}px ${oy + 15.5}px` }}>
          <rect x={ox + 21} y={oy + 15} width="2" height="4" fill={PALETTE.o} />
          <rect x={ox + 21.5} y={oy + 15.5} width="1" height="3" fill={PALETTE.G} />
          <rect x={ox + 21} y={oy + 19} width="2" height="1" fill={PALETTE.a} />
        </g>

        <Pixels rows={BODY} palette={PALETTE} x={ox} y={oy} />

        {/* antennelampje */}
        <rect x={ox + 11} y={oy} width="2" height="1" fill={err ? "#ff5c5c" : eye} className="antenna" />

        {/* ogen */}
        <g className={`eyes ${mood === "search" ? "scan" : ""} ${mood === "check" ? "look-up" : ""}`}>
          {sleepy ? (
            <>
              <rect x={ox + 8} y={oy + 8} width="2" height="1" fill={eye} opacity="0.8" />
              <rect x={ox + 14} y={oy + 8} width="2" height="1" fill={eye} opacity="0.8" />
            </>
          ) : happy ? (
            <>
              <rect x={ox + 8} y={oy + 7} width="1" height="1" fill={eye} /><rect x={ox + 9} y={oy + 6} width="1" height="1" fill={eye} />
              <rect x={ox + 10} y={oy + 7} width="1" height="1" fill={eye} />
              <rect x={ox + 13} y={oy + 7} width="1" height="1" fill={eye} /><rect x={ox + 14} y={oy + 6} width="1" height="1" fill={eye} />
              <rect x={ox + 15} y={oy + 7} width="1" height="1" fill={eye} />
            </>
          ) : err ? (
            <>
              {[[8, 6], [9, 7], [8, 8], [10, 6], [10, 8], [14, 6], [15, 7], [14, 8], [16, 6], [16, 8]].map(([x, y], i) => (
                <rect key={i} x={ox + x} y={oy + y} width="1" height="1" fill={eye} />
              ))}
            </>
          ) : (
            <>
              <rect className="eye" x={ox + 8} y={oy + 6} width="2" height="3" fill={eye} />
              <rect className="eye" x={ox + 14} y={oy + 6} width="2" height="3" fill={eye} />
              <rect x={ox + 8} y={oy + 6} width="1" height="1" fill="#ffffff" opacity="0.55" />
              <rect x={ox + 14} y={oy + 6} width="1" height="1" fill="#ffffff" opacity="0.55" />
            </>
          )}
        </g>

        {/* bril bij diepe analyse */}
        {mood === "deep" && (
          <g className="glasses">
            <rect x={ox + 7} y={oy + 5} width="4" height="1" fill="#c9b8ff" />
            <rect x={ox + 7} y={oy + 9} width="4" height="1" fill="#c9b8ff" />
            <rect x={ox + 7} y={oy + 5} width="1" height="5" fill="#c9b8ff" />
            <rect x={ox + 10} y={oy + 5} width="1" height="5" fill="#c9b8ff" />
            <rect x={ox + 13} y={oy + 5} width="4" height="1" fill="#c9b8ff" />
            <rect x={ox + 13} y={oy + 9} width="4" height="1" fill="#c9b8ff" />
            <rect x={ox + 13} y={oy + 5} width="1" height="5" fill="#c9b8ff" />
            <rect x={ox + 16} y={oy + 5} width="1" height="5" fill="#c9b8ff" />
            <rect x={ox + 11} y={oy + 6} width="2" height="1" fill="#c9b8ff" />
          </g>
        )}

        {/* mond */}
        {happy ? (
          <>
            <rect x={ox + 9} y={oy + 9} width="1" height="1" fill={eye} />
            <rect x={ox + 10} y={oy + 10} width="4" height="1" fill={eye} />
            <rect x={ox + 14} y={oy + 9} width="1" height="1" fill={eye} />
          </>
        ) : err ? (
          <>
            {[10, 12].map((x) => <rect key={x} x={ox + x} y={oy + 10} width="1" height="1" fill={eye} />)}
            {[11, 13].map((x) => <rect key={x} x={ox + x} y={oy + 9.5} width="1" height="1" fill={eye} />)}
          </>
        ) : mood === "check" ? (
          <rect x={ox + 11} y={oy + 9.5} width="2" height="1" fill={eye} opacity="0.8" />
        ) : (
          <rect x={ox + 10} y={oy + 10} width="4" height="0.6" fill={eye} opacity={sleepy ? 0.5 : 0.85} />
        )}

        {/* borstscherm: equalizer in de kleur van de stemming */}
        <g className={`chest ${sleepy ? "slow" : ""}`}>
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <rect key={i} className={`bar b${i}`} x={ox + 7 + i * 1.7} y={oy + 16} width="1" height="3" fill={eye} opacity="0.9"
              style={{ transformOrigin: `${ox + 7.5 + i * 1.7}px ${oy + 19}px` }} />
          ))}
        </g>
      </g>

      {/* attributen per stemming */}
      {mood === "search" && <g className="prop prop-mag"><Pixels rows={MAGNIFIER} palette={{ o: "#4aa8ff" }} x={32} y={11} /></g>}
      {mood === "learn" && (
        <g className="prop prop-bulb">
          <rect x={18.5} y={-0.5} width="7" height="9" fill="#ffd84a" opacity="0.12" className="bulb-glow" />
          <Pixels rows={BULB} palette={{ y: "#ffd84a", m: "#8a94a0" }} x={30} y={1} />
        </g>
      )}
      {mood === "backtest" && <g className="prop prop-clock"><Pixels rows={CLOCK} palette={{ c: "#7fd1ff" }} x={31} y={4} /></g>}
      {mood === "check" && (
        <g className="think">
          {[0, 1, 2].map((i) => <rect key={i} className={`td d${i}`} x={30 + i * 2.5} y={4} width="1.5" height="1.5" fill="#e6edf3" />)}
        </g>
      )}
      {mood === "trade" && (
        <g>
          {[[2, 0], [33, 0.6], [5, 1.2], [30, 1.8]].map(([x, d], i) => (
            <g key={i} className="coin" style={{ animationDelay: `${d}s` }}>
              <Pixels rows={COIN} palette={{ a: "#f5b83d", b: "#ffe08a" }} x={x} y={14} />
            </g>
          ))}
        </g>
      )}
      {mood === "idle" && (
        <g className="zzz">
          <text x="30" y="8" className="z z1">z</text>
          <text x="33" y="5" className="z z2">z</text>
          <text x="36" y="2.5" className="z z3">Z</text>
        </g>
      )}
      {mood === "error" && (
        <g>
          {[0, 1, 2].map((i) => <rect key={i} className="smoke" x={20 + i * 1.5} y={1} width="2" height="2" fill="#5f6b78"
            style={{ animationDelay: `${i * 0.5}s` }} />)}
        </g>
      )}
    </svg>
  );
}
