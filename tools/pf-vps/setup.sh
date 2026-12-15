#!/usr/bin/env bash
# Strategie 10+ papiertest (Polymarket <-> predict.fun, crypto 5 en 15 min, terugverkopen met winst) — op de eigen server.
#
# Gebruik (als root):
#   curl -sSL https://raw.githubusercontent.com/sverhoudenfp-debug/polymarket-bayes-bot/main/tools/pf-vps/setup.sh | bash
#
# Altijd papier: geen wallet, geen orders. De bot leest de orderboeken van predict.fun; daarvoor is jouw predict.fun
# API-sleutel nodig (alleen lezen). Het script vraagt daar één keer om; jij typt of plakt hem zelf (je ziet hem niet op het scherm).
# Hij wordt alleen op deze server bewaard (/opt/mm/pf/pf.env, niet leesbaar voor anderen).
# Uitkomst: http://<server>:8080/pf.json, getoond op de pagina /predictfun van het dashboard.
set -euo pipefail
RAW=https://raw.githubusercontent.com/sverhoudenfp-debug/polymarket-bayes-bot/main/tools/pf-vps
ROOT=/opt/mm/pf
[ "$(id -u)" -eq 0 ] || { echo "Start dit als root."; exit 1; }
id mm >/dev/null 2>&1 || useradd -m -s /bin/bash mm

echo "== 1/4 bot ophalen"
mkdir -p $ROOT /opt/mm/www
curl -fsSL $RAW/pfbot.py -o $ROOT/pfbot.py
curl -fsSL $RAW/kpmod.py -o $ROOT/kpmod.py
for f in pfbot.py kpmod.py; do
  python3 -c "import ast; ast.parse(open('$ROOT/$f').read())"
  grep -q "ALTIJD papier" $ROOT/$f || { echo "STOP: onverwacht bestand $f"; exit 1; }
done
mkdir -p $ROOT/master/data

echo "== 2/4 predict.fun API-sleutel"
if [ -s $ROOT/pf.env ] && grep -q '^PREDICT_API_KEY=.\+' $ROOT/pf.env; then
  echo "   sleutel staat al op de server — wordt hergebruikt"
else
  echo "   Plak je predict.fun API-sleutel en druk op Enter (je ziet niets verschijnen, dat is normaal):"
  read -rs PFKEY < /dev/tty
  echo
  [ -n "$PFKEY" ] || { echo "STOP: geen sleutel ingevuld"; exit 1; }
  umask 077
  printf 'PREDICT_API_KEY=%s\n' "$PFKEY" > $ROOT/pf.env
  unset PFKEY
fi
chown root:mm $ROOT/pf.env; chmod 640 $ROOT/pf.env
chown mm:mm $ROOT $ROOT/pfbot.py $ROOT/kpmod.py; chown -R mm:mm $ROOT/master; chown mm:mm /opt/mm/www

echo "== 3/4 dienst (start vanzelf opnieuw, ook na een herstart)"
cat > /etc/systemd/system/mm-pf.service <<EOF
[Unit]
Description=Strategie 10+ papiertest (Polymarket <-> predict.fun, terugverkopen met winst)
After=network-online.target
Wants=network-online.target
[Service]
User=mm
WorkingDirectory=$ROOT
EnvironmentFile=$ROOT/pf.env
Environment=PF_ROOT=$ROOT
Environment=PF_OUT=/opt/mm/www/pf.json
ExecStart=/usr/bin/python3 -u $ROOT/pfbot.py
StandardOutput=append:$ROOT/pfbot.log
StandardError=append:$ROOT/pfbot.log
Restart=always
RestartSec=15
MemoryMax=130M
[Install]
WantedBy=multi-user.target
EOF
cat > /etc/logrotate.d/mm-pf <<EOF
$ROOT/pfbot.log {
  size 20M
  rotate 2
  copytruncate
  missingok
  notifempty
}
EOF
systemctl daemon-reload
systemctl enable mm-pf >/dev/null 2>&1
systemctl restart mm-pf

echo "== 4/4 controle (±40 s)"
sleep 40
echo
echo "KLAAR. Strategie 10+ en Master-module (Kalshi <-> predict.fun) papiertest:"
printf '  %-8s %s\n' "mm-pf" "$(systemctl is-active mm-pf)"
tail -n 4 $ROOT/pfbot.log | sed 's/^/  /'
if tac $ROOT/pfbot.log | sed '/papiertest gestart/q' | grep -q "predict.fun 401\|HTTP Error 401"; then echo "  LET OP: predict.fun weigert de sleutel (401). Draai het script opnieuw na: rm $ROOT/pf.env"; fi
free -m | awk 'NR==2{printf "  geheugen in gebruik: %d van %d MB\n", $3, $2}'
