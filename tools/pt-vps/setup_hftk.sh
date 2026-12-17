#!/usr/bin/env bash
# Bot 4: dezelfde HFT-strategie als Bot 2, maar op Kalshi (BTC, ETH, SOL, XRP, DOGE, BNB · 15 min). ALTIJD papier.
# Geen sleutels nodig: Kalshi-marktgegevens zijn openbaar. Bot 2 en Bot 3 worden NIET aangeraakt.
#
# Gebruik (als root op de server):
#   curl -sSL https://raw.githubusercontent.com/sverhoudenfp-debug/polymarket-bayes-bot/main/tools/pt-vps/setup_hftk.sh | bash
#
# Gebruikt de bestaande Python-omgeving van Bot 2 alleen om te starten (er wordt niets in geïnstalleerd).
set -euo pipefail
RAW=https://raw.githubusercontent.com/sverhoudenfp-debug/polymarket-bayes-bot/main/tools/pt-vps
ROOT=/opt/mm/pt
HFT_REPO=https://github.com/Polytutor-AI-Labs/polymarket-black-scholes-hft-bot.git
HFT_COMMIT=58c16a869fb063acbb6ba853a247575783d97012

[ "$(id -u)" -eq 0 ] || { echo "Start dit als root."; exit 1; }
AVAIL=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
if [ ! -d $ROOT/hftk ] && [ "$AVAIL" -lt 140 ]; then
  echo "STOP: te weinig vrij geheugen ($AVAIL MB, nodig ±140 MB). Er is niets veranderd."; exit 1
fi
[ -x $ROOT/venv-hft/bin/python ] || { echo "STOP: Python-omgeving van Bot 2 niet gevonden"; exit 1; }

echo "== 1/3 Bot 4 ophalen (vaste versie van Bot 2 + Kalshi-marktlaag)"
sudo -u mm -H bash -lc "
  set -e
  cd $ROOT
  mkdir -p hftk-src
  [ -d hftk ] || git clone -q $HFT_REPO hftk
  (cd hftk && git fetch -q origin && git checkout -q -f $HFT_COMMIT && git clean -fdq -e out -e .env -e logs)
  for f in patch_hft.py patch_hft_kalshi.py kalshivenue.py; do curl -fsSL $RAW/\$f -o hftk-src/\$f; done
  curl -fsSL $RAW/pt_status.py -o $ROOT/pt_status.py.new
  python3 hftk-src/patch_hft.py $ROOT/hftk
  python3 hftk-src/patch_hft_kalshi.py $ROOT/hftk hftk-src/kalshivenue.py
  cat > $ROOT/hftk/.env <<'E'
BOT_MODE=paper
INITIAL_CAPITAL=200
FAST_ASSETS=BTC,ETH,SOL,XRP,DOGE,BNB
FAST_TIMEFRAMES=5m,15m
FAST_JOURNAL=false
REACT_MIN_INTERVAL_MS=50
E
  mkdir -p $ROOT/hftk/out
"
grep -qx 'BOT_MODE=paper' $ROOT/hftk/.env || { echo "STOP: papiermodus staat niet aan"; exit 1; }
if grep -qE '^(POLY_PRIVATE_KEY|POLY_API_KEY|POLY_API_SECRET)=.+' $ROOT/hftk/.env; then echo "STOP: sleutel gevonden"; exit 1; fi
grep -q 'live handelen is uitgeschakeld' $ROOT/hftk/bot/executor.py || { echo "STOP: live-blokkade ontbreekt"; exit 1; }

echo "== 2/3 dienst mm-hftk"
cat > /etc/systemd/system/mm-hftk.service <<EOF
[Unit]
Description=Bot 4: HFT-strategie op Kalshi papiertest
After=network-online.target
Wants=network-online.target
[Service]
User=mm
WorkingDirectory=$ROOT/hftk
Environment=HFT_OUT=$ROOT/hftk/out
ExecStartPre=/bin/sh -c 'grep -qx BOT_MODE=paper $ROOT/hftk/.env'
ExecStart=$ROOT/venv-hft/bin/python main.py
StandardOutput=null
StandardError=null
Restart=always
RestartSec=15
MemoryMax=160M
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable mm-hftk >/dev/null 2>&1
systemctl restart mm-hftk
mv $ROOT/pt_status.py.new $ROOT/pt_status.py && chown mm:mm $ROOT/pt_status.py
systemctl restart mm-pt-status

echo "== 3/3 controle (70 s wachten)"
sleep 70
for u in mm-hft mm-hftpf mm-hftk mm-pt-status; do printf '  %-13s %s\n' "$u" "$(systemctl is-active $u 2>/dev/null || true)"; done
python3 - <<'P'
import json
try:
    s = json.load(open("/opt/mm/pt/hftk/out/status.json"))
    print("  Bot 4:", s.get("sources"), "| saldo", s.get("capital"))
except Exception as e:
    print("  Bot 4: nog geen status (", e, ")")
P
grep -h "floor_strike" $ROOT/hftk/logs/*.log 2>/dev/null | tail -3 | sed 's/^/  /' || true
free -m | awk 'NR==2{printf "  geheugen in gebruik: %d van %d MB\n", $3, $2}'
echo "KLAAR. Bot 4 handelt pas na de start van een nieuwe ronde van 15 min (afstelling op de Kalshi-startprijs)."
