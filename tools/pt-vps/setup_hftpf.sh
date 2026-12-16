#!/usr/bin/env bash
# Bot 3: dezelfde HFT-strategie als Bot 2, maar op predict.fun (BTC, ETH, BNB · 5 en 15 min). ALTIJD papier.
# Stopt ook Bot 1 (mm-bs5) voorgoed. Bot 2 (mm-hft) wordt NIET aangeraakt: geen herstart, geen wijziging.
#
# Gebruik (als root op de server):
#   curl -sSL https://raw.githubusercontent.com/sverhoudenfp-debug/polymarket-bayes-bot/main/tools/pt-vps/setup_hftpf.sh | bash
#
# Gebruikt de predict.fun-sleutel (alleen lezen) die al in /opt/mm/pf/pf.env staat; die wordt nergens getoond.
# Gebruikt de bestaande Python-omgeving van Bot 2 alleen om te starten (er wordt niets in geïnstalleerd).
set -euo pipefail
RAW=https://raw.githubusercontent.com/sverhoudenfp-debug/polymarket-bayes-bot/main/tools/pt-vps
ROOT=/opt/mm/pt
HFT_REPO=https://github.com/Polytutor-AI-Labs/polymarket-black-scholes-hft-bot.git
HFT_COMMIT=58c16a869fb063acbb6ba853a247575783d97012
PFENV=/opt/mm/pf/pf.env

[ "$(id -u)" -eq 0 ] || { echo "Start dit als root."; exit 1; }
grep -q '^PREDICT_API_KEY=.\+' $PFENV 2>/dev/null || { echo "STOP: geen predict.fun-sleutel in $PFENV (eerst strategie 10+ installeren)"; exit 1; }
[ -x $ROOT/venv-hft/bin/python ] || { echo "STOP: Python-omgeving van Bot 2 niet gevonden"; exit 1; }

echo "== 1/4 Bot 1 stoppen (blijft uit, ook na een herstart; bestanden blijven bewaard)"
systemctl disable --now mm-bs5 >/dev/null 2>&1 || true
echo "  mm-bs5: $(systemctl is-active mm-bs5 2>/dev/null || true)"

echo "== 2/4 Bot 3 ophalen (vaste versie van Bot 2 + predict.fun-marktlaag)"
sudo -u mm -H bash -lc "
  set -e
  cd $ROOT
  mkdir -p hftpf-src
  [ -d hftpf ] || git clone -q $HFT_REPO hftpf
  (cd hftpf && git fetch -q origin && git checkout -q -f $HFT_COMMIT && git clean -fdq -e out -e .env -e logs)
  for f in patch_hft.py patch_hft_pf.py pfvenue.py; do curl -fsSL $RAW/\$f -o hftpf-src/\$f; done
  curl -fsSL $RAW/pt_status.py -o $ROOT/pt_status.py.new
  python3 hftpf-src/patch_hft.py $ROOT/hftpf
  python3 hftpf-src/patch_hft_pf.py $ROOT/hftpf hftpf-src/pfvenue.py
  cat > $ROOT/hftpf/.env <<'E'
BOT_MODE=paper
INITIAL_CAPITAL=200
FAST_ASSETS=BTC,ETH,BNB
FAST_TIMEFRAMES=5m,15m
FAST_JOURNAL=false
REACT_MIN_INTERVAL_MS=50
E
  mkdir -p $ROOT/hftpf/out
"
grep -qx 'BOT_MODE=paper' $ROOT/hftpf/.env || { echo "STOP: papiermodus staat niet aan"; exit 1; }
if grep -qE '^(POLY_PRIVATE_KEY|POLY_API_KEY|POLY_API_SECRET)=.+' $ROOT/hftpf/.env; then echo "STOP: sleutel gevonden"; exit 1; fi
grep -q 'live handelen is uitgeschakeld' $ROOT/hftpf/bot/executor.py || { echo "STOP: live-blokkade ontbreekt"; exit 1; }

echo "== 3/4 dienst mm-hftpf"
cat > /etc/systemd/system/mm-hftpf.service <<EOF
[Unit]
Description=Bot 3: HFT-strategie op predict.fun papiertest
After=network-online.target
Wants=network-online.target
[Service]
User=mm
WorkingDirectory=$ROOT/hftpf
EnvironmentFile=$PFENV
Environment=HFT_OUT=$ROOT/hftpf/out
ExecStartPre=/bin/sh -c 'grep -qx BOT_MODE=paper $ROOT/hftpf/.env'
ExecStart=$ROOT/venv-hft/bin/python main.py
StandardOutput=null
StandardError=null
Restart=always
RestartSec=15
MemoryMax=180M
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable mm-hftpf >/dev/null 2>&1
systemctl restart mm-hftpf
mv $ROOT/pt_status.py.new $ROOT/pt_status.py && chown mm:mm $ROOT/pt_status.py
systemctl restart mm-pt-status

echo "== 4/4 controle (70 s wachten)"
sleep 70
for u in mm-hft mm-hftpf mm-pt-status mm-bs5; do printf '  %-13s %s\n' "$u" "$(systemctl is-active $u 2>/dev/null || true)"; done
python3 - <<'P'
import json
try:
    s = json.load(open("/opt/mm/pt/hftpf/out/status.json"))
    print("  Bot 3:", s.get("sources"), "| saldo", s.get("capital"))
except Exception as e:
    print("  Bot 3: nog geen status (", e, ")")
P
grep -h "startPrice" $ROOT/hftpf/logs/*.log 2>/dev/null | tail -3 | sed 's/^/  /' || true
free -m | awk 'NR==2{printf "  geheugen in gebruik: %d van %d MB\n", $3, $2}'
echo "KLAAR. Bot 3 handelt pas nadat hij een predict.fun-startprijs heeft gezien (binnen 5-15 min)."
