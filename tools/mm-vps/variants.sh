#!/usr/bin/env bash
# Market-maker-bot papiertest — extra versies (C, D, E, ...) naast A en B, eenmalig te installeren.
#
# Gebruik (als root op de server, na setup.sh):
#   curl -sSL https://raw.githubusercontent.com/sverhoudenfp-debug/polymarket-bayes-bot/main/tools/mm-vps/variants.sh | bash
#
# Wat het doet:
#   * elke 10 minuten leest de server tools/mm-vps/variants.txt uit deze GitHub-repo en zet daarmee de extra versies
#     aan, bij of uit. Alleen INSTELLINGEN uit een vaste lijst (getallen) kunnen zo veranderen; de bot-code zelf niet.
#   * altijd MODE=paper: geen sleutels, geen echte orders (wordt bij elke start gecontroleerd).
#   * A en B blijven precies zoals ze zijn.
#   * de statuspagina toont alle versies; de logbestanden zijn leesbaar onder http://<server>:8080/data/<versie>/
#     (alleen papiergegevens, geen sleutels), zodat de verliezen geanalyseerd kunnen worden.
set -euo pipefail
ROOT=/opt/mm
SRC=$ROOT/polymarket-trading-bots/market-maker-bot
if [ "$(id -u)" -ne 0 ]; then echo "Start dit als root (of met sudo)."; exit 1; fi
[ -x $SRC/target/release/mm_v2 ] || { echo "STOP: eerst setup.sh draaien (bot niet gevonden)"; exit 1; }

echo "== 1/4 synchronisatie-script"
cat > $ROOT/sync.sh <<'SH'
#!/usr/bin/env bash
# Zet de extra papier-versies volgens variants.txt (GitHub). Draait elke 10 minuten als root.
set -u
ROOT=/opt/mm
SRC=$ROOT/polymarket-trading-bots/market-maker-bot
URL=https://raw.githubusercontent.com/sverhoudenfp-debug/polymarket-bayes-bot/main/tools/mm-vps/variants.txt
ALLOWED=" BS_WEIGHT LEAD_BETA LEAD_CAP_CENTS VOL_EARLY_MULT QUOTE_H_CENTS SKEW_K_CENTS NET_CAP_SHARES ORDER_SIZE_SHARES ZONE_LO_CENTS ZONE_HI_CENTS START_QUOTE_S STOP_BEFORE_CLOSE_S REPRICE_THR_CENTS FILL_PAUSE_S PULL_USD PULL_WINDOW_MS PULL_PAUSE_MS WARMUP_S MAX_INFLIGHT BATCH MAX_DAILY_LOSS_USD MAX_WINDOW_COST_USD "

# logbestanden leesbaar maken voor de analyse + te grote bestanden inkorten (schijf is 10 GB)
mkdir -p $ROOT/www/data
for d in $ROOT/run_*; do v=${d##*/run_}; [ -d "$d/logs" ] && ln -sfn "$d/logs" "$ROOT/www/data/$v"; done
find $ROOT/run_*/logs -name state.jsonl -size +150M -exec truncate -s 0 {} \; 2>/dev/null
find $ROOT/run_*/logs -name orders.jsonl -size +400M -exec truncate -s 0 {} \; 2>/dev/null

tmp=$(mktemp); trap 'rm -f "$tmp"' EXIT
curl -fsSL --max-time 20 "$URL?t=$(date +%s)" -o "$tmp" || exit 0
keep=" "
while IFS='|' read -r name label settings; do
  name=$(echo "$name" | tr -d ' \r'); label=$(echo "$label" | sed 's/^ *//; s/ *$//')
  [[ "$name" =~ ^[c-z]$ ]] || continue
  dir=$ROOT/run_$name; new=$(mktemp)
  cp $SRC/.env.example "$new"
  sed -i 's/^MODE=.*/MODE=paper/; s/^RUN_HOURS=.*/RUN_HOURS=720/' "$new"
  ok=1
  for kv in $settings; do
    k=${kv%%=*}; val=${kv#*=}
    if [[ "$ALLOWED" != *" $k "* ]] || ! [[ "$val" =~ ^-?[0-9]+(\.[0-9]+)?$ ]]; then echo "variant $name: '$kv' niet toegestaan"; ok=0; break; fi
    if grep -q "^$k=" "$new"; then sed -i "s/^$k=.*/$k=$val/" "$new"; else echo "$k=$val" >> "$new"; fi
  done
  # veiligheid: altijd papier, nooit sleutels
  grep -q '^MODE=paper$' "$new" && ! grep -qE '^POLYGON_PRIVATE_KEY=.+' "$new" || ok=0
  [ $ok = 1 ] || { rm -f "$new"; continue; }
  keep="$keep$name "
  mkdir -p "$dir"
  if ! cmp -s "$new" "$dir/.env"; then
    # andere instellingen = nieuwe meting: oude logboeken apart zetten zodat de stand alleen de huidige instelling telt
    [ -d "$dir/logs" ] && mv "$dir/logs" "$dir/archief_$(date +%Y%m%d_%H%M)"
    cp "$new" "$dir/.env"
    echo "$label" > "$dir/label.txt"; echo "$settings" > "$dir/settings.txt"
    chown -R mm:mm "$dir"
    systemctl enable mm-var@$name >/dev/null 2>&1; systemctl restart mm-var@$name
    echo "variant $name gestart: $settings"
  else
    echo "$label" > "$dir/label.txt"; chown mm:mm "$dir/label.txt"
    systemctl is-active -q mm-var@$name || systemctl enable --now mm-var@$name >/dev/null 2>&1
  fi
  rm -f "$new"
done < <(grep -vE '^\s*(#|$)' "$tmp")
# versies die niet meer in de lijst staan: stoppen (logboeken blijven bewaard)
for d in $ROOT/run_[c-z]; do
  [ -d "$d" ] || continue; v=${d##*/run_}
  [[ "$keep" == *" $v "* ]] || { systemctl disable --now mm-var@$v >/dev/null 2>&1 && echo "variant $v gestopt"; rm -f "$d/label.txt"; }
done
exit 0
SH
chmod 700 $ROOT/sync.sh

echo "== 2/4 diensten voor de extra versies en de 10-minuten-controle"
cat > /etc/systemd/system/mm-var@.service <<EOF
[Unit]
Description=market-maker-bot papiertest extra versie %i
After=network-online.target
Wants=network-online.target
[Service]
User=mm
WorkingDirectory=$ROOT/run_%i
ExecStartPre=/bin/sh -c 'grep -qx MODE=paper $ROOT/run_%i/.env'
ExecStart=$SRC/target/release/mm_v2
Restart=always
RestartSec=10
[Install]
WantedBy=multi-user.target
EOF
cat > /etc/systemd/system/mm-sync.service <<EOF
[Unit]
Description=extra papier-versies bijwerken volgens GitHub
[Service]
Type=oneshot
ExecStart=$ROOT/sync.sh
EOF
cat > /etc/systemd/system/mm-sync.timer <<EOF
[Unit]
Description=extra papier-versies elke 10 minuten bijwerken
[Timer]
OnBootSec=2min
OnUnitActiveSec=10min
[Install]
WantedBy=timers.target
EOF

echo "== 3/4 statuspagina voor alle versies"
cat > $ROOT/status.py <<'PY'
#!/usr/bin/env python3
# Maakt elke minuut /opt/mm/www/index.html: stand van alle papier-versies (A, B en de extra versies).
import glob, json, html, time, os
os.makedirs('/opt/mm/www', exist_ok=True)
NAMES = {'a': 'A — standaard', 'b': 'B — beste instelling (BS 1, h 5¢, reprice 4¢)'}
def load(v):
    rows = []
    for f in sorted(glob.glob(f'/opt/mm/run_{v}/logs/*/windows.jsonl')):
        for line in open(f):
            try: rows.append(json.loads(line))
            except Exception: pass
    return rows
def summ(rows):
    n = len(rows); pnl = sum(r.get('pnl', 0) for r in rows)
    return dict(n=n, pnl=pnl, per=(pnl / n if n else 0), win=sum(r['pnl'] > 0 for r in rows), loss=sum(r['pnl'] < 0 for r in rows),
                flat=sum(r['pnl'] == 0 for r in rows), cost=sum(r.get('cost', 0) for r in rows), reb=sum(r.get('reb_est') or 0 for r in rows))
def versions():
    out = [(v, NAMES[v]) for v in ('a', 'b') if os.path.isdir(f'/opt/mm/run_{v}')]
    for d in sorted(glob.glob('/opt/mm/run_[c-z]')):
        lf = f'{d}/label.txt'
        if os.path.exists(lf):
            v = d[-1]; out.append((v, f'{v.upper()} — {open(lf).read().strip()}'))
    return out
while True:
    out = []
    for v, name in versions():
        rows = load(v); s = summ(rows)
        last = ''.join(f"<tr><td>{len(rows) - i}</td><td>{'UP' if r.get('up') else 'DOWN'}</td><td>${r.get('cost', 0):.2f}</td><td class={'p' if r['pnl'] > 0 else 'n' if r['pnl'] < 0 else ''}>{r['pnl']:+.2f}</td></tr>"
                       for i, r in enumerate(reversed(rows[-15:])))
        out.append(f"""<section><h2>{html.escape(name)}</h2>
<p class=big><b class={'p' if s['pnl'] >= 0 else 'n'}>{s['pnl']:+.2f} USD</b> over {s['n']} markten ({s['per']:+.2f} per markt)</p>
<p>{s['win']} gewonnen · {s['loss']} verloren · {s['flat']} gelijk · ingezet ${s['cost']:,.2f} · niet meegeteld: maker-vergoeding ±${s['reb']:.2f}</p>
<table><tr><th>#</th><th>winnaar</th><th>ingezet</th><th>resultaat</th></tr>{last}</table></section>""")
    page = f"""<!doctype html><meta charset=utf-8><meta http-equiv=refresh content=60><title>Market-maker papiertest</title>
<style>body{{font:15px system-ui;background:#0f1115;color:#e8e8e8;max-width:980px;margin:24px auto;padding:0 16px}}
section{{background:#171a21;border-radius:10px;padding:16px 20px;margin:16px 0}}h2{{margin:0 0 6px;font-size:17px}}
.big{{font-size:22px;margin:4px 0}}.p{{color:#3ddc84}}.n{{color:#ff6b6b}}table{{border-collapse:collapse;width:100%;font-size:13px}}
td,th{{padding:4px 8px;border-bottom:1px solid #262a33;text-align:left}}small{{color:#9aa0a6}}</style>
<h1>Market-maker-bot · papiertest (nepgeld)</h1><small>Bijgewerkt {time.strftime('%Y-%m-%d %H:%M UTC', time.gmtime())} · ververst elke minuut · BTC 5-minutenmarkten · 10 aandelen per order</small>
{''.join(out)}"""
    open('/opt/mm/www/index.html.tmp', 'w').write(page); os.replace('/opt/mm/www/index.html.tmp', '/opt/mm/www/index.html')
    time.sleep(60)
PY
chown mm:mm $ROOT/status.py

echo "== 4/4 starten"
systemctl daemon-reload
systemctl enable --now mm-sync.timer >/dev/null
$ROOT/sync.sh
systemctl restart mm-status
sleep 5
echo
echo "KLAAR. Draaiende papier-versies:"
for u in mm-a mm-b $(systemctl list-units --plain --no-legend 'mm-var@*' | awk '{print $1}'); do printf '  %-16s %s\n' "$u" "$(systemctl is-active $u)"; done
echo "Wijzigingen in GitHub (variants.txt) worden elke 10 minuten opgepakt. Statuspagina: http://$(hostname -I | awk '{print $1}'):8080"
