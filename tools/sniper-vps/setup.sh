#!/usr/bin/env bash
# Sniper-papiertest (Benj4minCup "TWAP End-Cycle Sniper") — dag en nacht, naast de market-maker-bots.
#
# Gebruik (als root op dezelfde server, na tools/mm-vps/setup.sh):
#   curl -sSL https://raw.githubusercontent.com/sverhoudenfp-debug/polymarket-bayes-bot/main/tools/sniper-vps/setup.sh | bash
#
# Altijd papier: geen sleutels, geen wallet, geen echte orders. Bot-code vastgezet op de nagekeken versie.
# Twee kleine, openbare aanpassingen (zie patch_paper.py en patch_feeds.py in deze map):
#   1. papier-aankopen tegen de echte beste prijs + 1¢ en met de echte Polymarket-kosten (origineel: altijd 99¢, geen kosten);
#   2. prijzen via openbare Coinbase-koersen + zelf berekende 60s-TWAP (de oude Polymarket-prijsstroom bestaat niet meer).
# Uitkomst: http://<server>:8080/sniper.json, getoond op de pagina /sniper van het dashboard.
set -euo pipefail
REPO=https://github.com/Benj4minCup/Polymarket-Trading-Bot-python.git
COMMIT=a2b3c97abcce65503e518039f3e7ebf09d4274e7
RAW=https://raw.githubusercontent.com/sverhoudenfp-debug/polymarket-bayes-bot/main/tools/sniper-vps
ROOT=/opt/mm/sniper
BOT=$ROOT/src/Polymarket-Twap-end-cycle-sniper-presign

if [ "$(id -u)" -ne 0 ]; then echo "Start dit als root (of met sudo)."; exit 1; fi
id mm >/dev/null 2>&1 || { echo "STOP: eerst de market-maker-installatie (tools/mm-vps/setup.sh) draaien"; exit 1; }

echo "== 1/5 benodigde programma's"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq && apt-get install -y -qq python3-venv python3-yaml git curl >/dev/null

echo "== 2/5 bot ophalen (vaste, nagekeken versie) en papier-aanpassingen toepassen"
mkdir -p $ROOT/run && chown -R mm:mm $ROOT
sudo -u mm -H bash -lc "
  set -e
  cd $ROOT
  [ -d src ] || git clone -q $REPO src
  cd src && git fetch -q origin && git checkout -q -f $COMMIT
  for f in patch_paper.py patch_feeds.py make_config.py sniper_status.py; do curl -fsSL $RAW/\$f -o $ROOT/\$f; done
  python3 $ROOT/patch_paper.py $BOT/src/polybot5m/execution/paper_exchange.py
  python3 $ROOT/patch_feeds.py $BOT/src/polybot5m/data/polymarket_rtds_feed.py
"

echo "== 3/5 Python-omgeving (duurt een paar minuten)"
sudo -u mm -H bash -lc "
  set -e
  [ -x $ROOT/venv/bin/python ] || python3 -m venv $ROOT/venv
  $ROOT/venv/bin/pip -q install --upgrade pip
  cd $BOT && $ROOT/venv/bin/pip -q install -e . 2>&1 | grep -v 'WARNING' | tail -2 || true
  $ROOT/venv/bin/python $ROOT/make_config.py $BOT/config/default.yaml $ROOT/run/config.yaml both
"
# veiligheid: papier aan, geen sleutels
grep -q 'paper_trading: true' $ROOT/run/config.yaml || { echo "STOP: papiermodus staat niet aan"; exit 1; }
if grep -qiE '^\s*(private_key|POLY_PRIVATE_KEY|PRIVATE_KEY)\s*[:=]\s*\S+' $ROOT/run/config.yaml; then echo "STOP: sleutel gevonden"; exit 1; fi

echo "== 4/5 diensten (start vanzelf opnieuw, ook na een herstart)"
cat > /etc/systemd/system/mm-sniper.service <<EOF
[Unit]
Description=Sniper papiertest (Buy1 + Buy3, BTC 5 min)
After=network-online.target
Wants=network-online.target
[Service]
User=mm
WorkingDirectory=$ROOT/run
Environment=PAPER_FILLS_JSONL=$ROOT/run/paper_fills.jsonl
Environment=PAPER_FEE_RATE=0.05
Environment=PAPER_SLIP=0.01
ExecStartPre=/bin/sh -c 'grep -q "paper_trading: true" $ROOT/run/config.yaml'
ExecStart=$ROOT/venv/bin/polybot5m -c $ROOT/run/config.yaml run --paper
StandardOutput=null
Restart=always
RestartSec=15
MemoryMax=220M
[Install]
WantedBy=multi-user.target
EOF
cat > /etc/systemd/system/mm-sniper-status.service <<EOF
[Unit]
Description=Sniper papiertest statusbestand
[Service]
User=mm
ExecStart=/usr/bin/python3 $ROOT/sniper_status.py
Restart=always
RestartSec=20
[Install]
WantedBy=multi-user.target
EOF
mkdir -p /opt/mm/www && chown mm:mm /opt/mm/www
systemctl daemon-reload
systemctl enable --now mm-sniper mm-sniper-status >/dev/null
systemctl restart mm-sniper mm-sniper-status

echo "== 5/5 controle"
sleep 20
echo
echo "KLAAR. Sniper-papiertest:"
for u in mm-sniper mm-sniper-status; do printf '  %-18s %s\n' "$u" "$(systemctl is-active $u)"; done
free -m | awk 'NR==2{printf "  geheugen in gebruik: %d van %d MB\n", $3, $2}'
df -h / | awk 'NR==2{printf "  schijf in gebruik: %s van %s\n", $3, $2}'
echo "Eerste trades verschijnen in de laatste minuut van een 5-minutenmarkt, als de voorwaarden kloppen."
