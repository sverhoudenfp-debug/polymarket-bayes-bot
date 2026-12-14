#!/usr/bin/env bash
# Twee Polytutor-bots als papiertest, dag en nacht, naast de Sniper en Strategie 4+.
#
#  1. polymarket-btc-5min-black-scholes-bot  -> paper_ab.py: 1 koop-versie + 3 bied-versies (+ snelheidstest), BTC 5 min
#  2. polymarket-black-scholes-hft-bot       -> koopt bij voldoende voordeel, 6 munten, 5 en 15 min
#
# Gebruik (als root op de server):
#   curl -sSL https://raw.githubusercontent.com/sverhoudenfp-debug/polymarket-bayes-bot/main/tools/pt-vps/setup.sh | bash
#
# Altijd papier: geen sleutels, geen wallet, geen echte orders. Bot-code vastgezet op de nagekeken versie.
# Bot 1 draait onveranderd. Bot 2 krijgt de aanpassingen uit patch_hft.py (eigen Chainlink-prijs, exacte
# startprijs van Polymarket, het echte tarief per markt, live handelen uitgeschakeld).
# Uitkomst: http://<server>:8080/polytutor.json, getoond op de pagina /polytutor van het dashboard.
set -euo pipefail
RAW=https://raw.githubusercontent.com/sverhoudenfp-debug/polymarket-bayes-bot/main/tools/pt-vps
ROOT=/opt/mm/pt
BS5_REPO=https://github.com/Polytutor-AI-Labs/polymarket-btc-5min-black-scholes-bot.git
BS5_COMMIT=1634c5a7dd9ec0fca5e8aa18613f54e0e20e8f2f
HFT_REPO=https://github.com/Polytutor-AI-Labs/polymarket-black-scholes-hft-bot.git
HFT_COMMIT=58c16a869fb063acbb6ba853a247575783d97012

[ "$(id -u)" -eq 0 ] || { echo "Start dit als root."; exit 1; }
id mm >/dev/null 2>&1 || useradd -m -s /bin/bash mm

echo "== 1/5 benodigde programma's"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq && apt-get install -y -qq python3-venv git curl >/dev/null
mkdir -p $ROOT /opt/mm/www && chown -R mm:mm $ROOT /opt/mm/www

echo "== 2/5 bots ophalen (vaste, nagekeken versies)"
sudo -u mm -H bash -lc "
  set -e
  cd $ROOT
  [ -d bs5 ] || git clone -q $BS5_REPO bs5
  (cd bs5 && git fetch -q origin && git checkout -q -f $BS5_COMMIT)
  [ -d hft ] || git clone -q $HFT_REPO hft
  (cd hft && git fetch -q origin && git checkout -q -f $HFT_COMMIT)
  curl -fsSL $RAW/patch_hft.py -o $ROOT/patch_hft.py
  curl -fsSL $RAW/pt_status.py -o $ROOT/pt_status.py
  python3 $ROOT/patch_hft.py $ROOT/hft
  cat > $ROOT/hft/.env <<'E'
BOT_MODE=paper
INITIAL_CAPITAL=200
FAST_ASSETS=BTC,ETH,SOL,XRP,DOGE,BNB
FAST_TIMEFRAMES=5m,15m
FAST_JOURNAL=false
REACT_MIN_INTERVAL_MS=50
E
"
# veiligheid: papier, geen sleutels
grep -qx 'BOT_MODE=paper' $ROOT/hft/.env || { echo "STOP: papiermodus staat niet aan"; exit 1; }
if grep -qE '^(POLY_PRIVATE_KEY|POLY_API_KEY|POLY_API_SECRET)=.+' $ROOT/hft/.env; then echo "STOP: sleutel gevonden"; exit 1; fi

echo "== 3/5 Python-omgevingen (duurt een paar minuten)"
sudo -u mm -H bash -lc "
  set -e
  [ -x $ROOT/venv-bs5/bin/python ] || python3 -m venv $ROOT/venv-bs5
  $ROOT/venv-bs5/bin/pip -q install requests websockets aiohttp click rich 2>&1 | tail -1 || true
  [ -x $ROOT/venv-hft/bin/python ] || python3 -m venv $ROOT/venv-hft
  $ROOT/venv-hft/bin/pip -q install aiohttp loguru pydantic pydantic-settings rich tenacity 2>&1 | tail -1 || true
"

echo "== 4/5 diensten (starten vanzelf opnieuw, ook na een herstart)"
cat > /etc/systemd/system/mm-bs5.service <<EOF
[Unit]
Description=Polytutor BTC 5 min Black-Scholes papier A/B
After=network-online.target
Wants=network-online.target
[Service]
User=mm
WorkingDirectory=$ROOT/bs5
ExecStart=$ROOT/venv-bs5/bin/python paper_ab.py --log-file $ROOT/bs5/paper_ab.log
StandardOutput=null
StandardError=null
Restart=always
RestartSec=15
MemoryMax=160M
[Install]
WantedBy=multi-user.target
EOF
cat > /etc/systemd/system/mm-hft.service <<EOF
[Unit]
Description=Polytutor HFT-bot papiertest
After=network-online.target
Wants=network-online.target
[Service]
User=mm
WorkingDirectory=$ROOT/hft
Environment=HFT_OUT=$ROOT/hft/out
ExecStartPre=/bin/sh -c 'grep -qx BOT_MODE=paper $ROOT/hft/.env'
ExecStart=$ROOT/venv-hft/bin/python main.py
StandardOutput=null
StandardError=null
Restart=always
RestartSec=15
MemoryMax=200M
[Install]
WantedBy=multi-user.target
EOF
cat > /etc/systemd/system/mm-pt-status.service <<EOF
[Unit]
Description=Polytutor papiertest statusbestand
[Service]
User=mm
Environment=BS5_DATA=$ROOT/bs5/paper_data
Environment=HFT_OUT=$ROOT/hft/out
Environment=PT_OUT=/opt/mm/www/polytutor.json
ExecStart=/usr/bin/python3 $ROOT/pt_status.py
Restart=always
RestartSec=20
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable mm-bs5 mm-hft mm-pt-status >/dev/null 2>&1
systemctl restart mm-bs5 mm-hft mm-pt-status

echo "== 5/5 controle"
sleep 25
echo
echo "KLAAR. Polytutor-papiertests:"
for u in mm-bs5 mm-hft mm-pt-status mm-sniper mm-s4 mm-web; do printf '  %-14s %s\n' "$u" "$(systemctl is-active $u)"; done
free -m | awk 'NR==2{printf "  geheugen in gebruik: %d van %d MB\n", $3, $2}'
df -h / | awk 'NR==2{printf "  schijf in gebruik: %s van %s\n", $3, $2}'
