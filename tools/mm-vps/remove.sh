#!/usr/bin/env bash
# Market-maker papiertest (A t/m E) helemaal stoppen en van de server halen.
# De Sniper, Strategie 4+ en de webserver (poort 8080) blijven gewoon draaien.
# Een klein archief met de eindresultaten (windows.jsonl per versie) blijft bewaard in /opt/mm/archief-marketmaker.
#
# Gebruik (als root op de server):
#   curl -sSL https://raw.githubusercontent.com/sverhoudenfp-debug/polymarket-bayes-bot/main/tools/mm-vps/remove.sh | bash
set -uo pipefail
ROOT=/opt/mm
[ "$(id -u)" -eq 0 ] || { echo "Start dit als root."; exit 1; }

echo "== 1/4 market-maker-diensten stoppen en uitzetten"
UNITS="mm-a mm-b mm-status mm-sync.timer mm-sync $(systemctl list-units --all --plain --no-legend 'mm-var@*' | awk '{print $1}')"
systemctl disable --now $UNITS >/dev/null 2>&1
rm -f /etc/systemd/system/mm-a.service /etc/systemd/system/mm-b.service /etc/systemd/system/mm-var@.service \
      /etc/systemd/system/mm-status.service /etc/systemd/system/mm-sync.service /etc/systemd/system/mm-sync.timer
systemctl daemon-reload; systemctl reset-failed >/dev/null 2>&1

echo "== 2/4 eindresultaten bewaren (klein)"
mkdir -p $ROOT/archief-marketmaker
for d in $ROOT/run_*; do
  [ -d "$d" ] || continue; v=${d##*/run_}
  cat "$d"/logs/*/windows.jsonl > $ROOT/archief-marketmaker/$v-windows.jsonl 2>/dev/null
done

echo "== 3/4 bot-bestanden, logboeken en bouwprogramma's weghalen"
rm -rf $ROOT/run_* $ROOT/polymarket-trading-bots $ROOT/status.py $ROOT/sync.sh $ROOT/variants.txt
rm -rf /home/mm/.cargo /home/mm/.rustup
rm -rf $ROOT/www/data $ROOT/www/index.html

echo "== 4/4 controle"
for u in mm-web mm-sniper mm-sniper-status mm-s4; do printf '  %-18s %s\n' "$u" "$(systemctl is-active $u)"; done
df -h / | tail -1 | awk '{print "  schijf: "$3" van "$2" gebruikt"}'
echo "Klaar: de market-maker is weg. Sniper en Strategie 4+ draaien door."
