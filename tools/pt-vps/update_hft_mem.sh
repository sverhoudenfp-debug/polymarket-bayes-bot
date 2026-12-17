#!/usr/bin/env bash
# Geheugen-opruiming voor Bot 2 (mm-hft) en Bot 3 (mm-hftpf). Verandert niets aan de strategie:
# alleen administratie van rondes die al uren voorbij zijn en oude afgesloten posities wordt vergeten.
# Elke bot wordt pas herstart als hij GEEN open posities heeft (max. 15 min wachten), zodat er niets verloren gaat.
#
# Gebruik (als root):
#   curl -sSL https://raw.githubusercontent.com/sverhoudenfp-debug/polymarket-bayes-bot/main/tools/pt-vps/update_hft_mem.sh | bash
set -euo pipefail
RAW=https://raw.githubusercontent.com/sverhoudenfp-debug/polymarket-bayes-bot/main/tools/pt-vps
ROOT=/opt/mm/pt
HFT_COMMIT=58c16a869fb063acbb6ba853a247575783d97012
[ "$(id -u)" -eq 0 ] || { echo "Start dit als root."; exit 1; }

echo "== 1/3 code bijwerken (alleen de opruiming)"
sudo -u mm -H bash -c "
  set -e
  cd $ROOT
  curl -fsSL $RAW/patch_hft.py -o $ROOT/patch_hft.py
  python3 $ROOT/patch_hft.py $ROOT/hft
  if [ -d $ROOT/hftpf ]; then
    mkdir -p hftpf-src
    for f in patch_hft.py patch_hft_pf.py pfvenue.py; do curl -fsSL $RAW/\$f -o hftpf-src/\$f; done
    (cd $ROOT/hftpf && git checkout -q -f $HFT_COMMIT && git clean -fdq -e out -e .env -e logs)
    python3 hftpf-src/patch_hft.py $ROOT/hftpf
    python3 hftpf-src/patch_hft_pf.py $ROOT/hftpf hftpf-src/pfvenue.py
  fi
" 2>&1 | { grep -v cargo || true; }
for d in hft hftpf; do
  [ -d $ROOT/$d ] || continue
  grep -q '_prune_old' $ROOT/$d/bot/updown.py || { echo "STOP: opruiming niet gevonden in $d"; exit 1; }
  grep -qx 'BOT_MODE=paper' $ROOT/$d/.env || { echo "STOP: papiermodus staat niet aan in $d"; exit 1; }
done

restart_when_flat() {   # $1 = dienst, $2 = map
  local u=$1 d=$2 i
  [ -d $ROOT/$d ] || return 0
  for i in $(seq 1 180); do
    n=$(python3 -c "import json;print(json.load(open('$ROOT/$d/out/status.json')).get('open',1))" 2>/dev/null || echo 1)
    if [ "$n" = "0" ]; then systemctl restart $u; echo "  $u herstart (geen open posities)"; return 0; fi
    sleep 5
  done
  echo "  $u: na 15 min nog open posities, toch herstart"; systemctl restart $u
}
echo "== 2/3 herstarten zodra er geen open posities zijn"
restart_when_flat mm-hft hft
restart_when_flat mm-hftpf hftpf

echo "== 3/3 controle (60 s)"
sleep 60
for u in mm-hft mm-hftpf mm-pt-status; do printf '  %-13s %s\n' "$u" "$(systemctl is-active $u 2>/dev/null || true)"; done
ps -eo rss,pcpu,cmd --sort=-rss | grep -E 'venv-hft/bin/python main.py' | grep -v grep | awk '{printf "  bot: %d MB, %s%% processor\n", $1/1024, $2}'
awk '/MemAvailable/{print "  vrij geheugen: " int($2/1024) " MB"}' /proc/meminfo
echo "KLAAR."
