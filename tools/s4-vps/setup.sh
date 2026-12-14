#!/usr/bin/env bash
# Strategie 4+ papiertest (Polymarket <-> Kalshi 15 min, met verkoopregel) — dag en nacht op de eigen server.
#
# Gebruik (als root, op dezelfde server als de market-maker-bots):
#   curl -sSL https://raw.githubusercontent.com/sverhoudenfp-debug/polymarket-bayes-bot/main/tools/s4-vps/setup.sh | bash
#
# Altijd papier: geen sleutels, geen wallet, geen echte orders. Alleen openbare marktgegevens.
# Uitkomst: http://<server>:8080/s4.json, getoond op de pagina /strategie4 van het dashboard.
set -euo pipefail
RAW=https://raw.githubusercontent.com/sverhoudenfp-debug/polymarket-bayes-bot/main/tools/s4-vps
ROOT=/opt/mm/s4
if [ "$(id -u)" -ne 0 ]; then echo "Start dit als root (of met sudo)."; exit 1; fi
id mm >/dev/null 2>&1 || { echo "STOP: eerst de market-maker-installatie (tools/mm-vps/setup.sh) draaien"; exit 1; }

echo "== 1/3 bot ophalen"
mkdir -p $ROOT /opt/mm/www
curl -fsSL $RAW/s4bot.py -o $ROOT/s4bot.py
python3 -c "import ast,sys; ast.parse(open('$ROOT/s4bot.py').read())"
grep -q "ALTIJD papier" $ROOT/s4bot.py || { echo "STOP: onverwacht bestand"; exit 1; }
chown -R mm:mm $ROOT /opt/mm/www

echo "== 2/3 dienst (start vanzelf opnieuw, ook na een herstart)"
cat > /etc/systemd/system/mm-s4.service <<EOF
[Unit]
Description=Strategie 4+ papiertest (Polymarket <-> Kalshi 15 min, met verkoopregel)
After=network-online.target
Wants=network-online.target
[Service]
User=mm
WorkingDirectory=$ROOT
Environment=S4_ROOT=$ROOT
Environment=S4_OUT=/opt/mm/www/s4.json
ExecStart=/usr/bin/python3 -u $ROOT/s4bot.py
StandardOutput=append:$ROOT/s4bot.log
StandardError=append:$ROOT/s4bot.log
Restart=always
RestartSec=15
MemoryMax=120M
[Install]
WantedBy=multi-user.target
EOF
# logboek klein houden
cat > /etc/logrotate.d/mm-s4 <<EOF
$ROOT/s4bot.log {
  size 20M
  rotate 2
  copytruncate
  missingok
  notifempty
}
EOF
systemctl daemon-reload
systemctl enable --now mm-s4 >/dev/null
systemctl restart mm-s4

echo "== 3/3 controle"
sleep 25
echo
echo "KLAAR. Strategie 4+ papiertest:"
printf '  %-10s %s\n' "mm-s4" "$(systemctl is-active mm-s4)"
tail -n 3 $ROOT/s4bot.log | sed 's/^/  /'
free -m | awk 'NR==2{printf "  geheugen in gebruik: %d van %d MB\n", $3, $2}'
echo "De bot koopt alleen als een paar na alle kosten echt winst geeft; dat kan even duren."
