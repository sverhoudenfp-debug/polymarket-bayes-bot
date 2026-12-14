#!/usr/bin/env bash
# Market-maker papiertest: aanpassing aan Polymarkets nieuwe beurs-motor "Nex" (sinds 14 dec 2026, ±07:00 NL).
#
# Wat er misging: Nex stuurt trades zonder transactie-code (transaction_hash = ""). De bot gebruikte die code
# om dubbele meldingen over te slaan. Met een lege code leek elke trade na de eerste "al gezien", dus kreeg
# de papierbot geen enkele vulling meer (A t/m E: 0 fills sinds 06:00 UTC).
#
# De fix: als de code leeg is, gebruikt de bot tijdstip + aantal van de trade als kenmerk. Verder verandert er
# NIETS aan de strategie of instellingen van A t/m E. De lege rondes sinds de overstap worden uit de
# statistieken gehaald (er wordt een reservekopie bewaard), omdat de bot in die rondes blind was.
#
# Gebruik (als root op de server):
#   curl -sSL https://raw.githubusercontent.com/sverhoudenfp-debug/polymarket-bayes-bot/main/tools/mm-vps/nexfix.sh | bash
set -euo pipefail
ROOT=/opt/mm
SRC=$ROOT/polymarket-trading-bots/market-maker-bot
NEX_START=1797228000   # 14 dec 2026 06:00 UTC (begin onderhoud)
[ "$(id -u)" -eq 0 ] || { echo "Start dit als root."; exit 1; }

echo "== 1/4 code aanpassen (alleen het lezen van trades)"
python3 - "$SRC/src/parse.rs" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
old = 'tx: it["transaction_hash"].as_str().map(|s| s.to_string()),'
new = ('tx: match it["transaction_hash"].as_str() { Some(h) if !h.is_empty() => Some(h.to_string()), '
       '_ => Some(format!("nex:{}:{}", it["timestamp"].as_str().unwrap_or(""), it["size"].as_str().unwrap_or(""))) },')
if new in s: print("   al aangepast"); sys.exit()
assert s.count(old) == 1, "onverwachte code, niets veranderd"
open(p, "w").write(s.replace(old, new)); print("   aangepast")
PY
chown mm:mm "$SRC/src/parse.rs"

echo "== 2/4 opnieuw bouwen (±3-8 minuten)"
sudo -u mm -H bash -lc "source ~/.cargo/env && cd $SRC && cargo build --release 2>&1 | tail -1"

echo "== 3/4 bots even stoppen en blinde rondes uit de statistieken halen"
UNITS="mm-a mm-b"; for v in $(ls -d $ROOT/run_* | sed 's#.*/run_##'); do case $v in a|b) ;; *) UNITS="$UNITS mm-var@$v";; esac; done
systemctl stop $UNITS || true
python3 - "$NEX_START" <<'PY'
import glob, json, sys, shutil
t0 = int(sys.argv[1])
for f in glob.glob('/opt/mm/run_*/logs/*/windows.jsonl'):
    keep, drop = [], 0
    for line in open(f):
        try: r = json.loads(line)
        except Exception: keep.append(line); continue
        if (r.get('win') or 0) >= t0 and not r.get('fills'): drop += 1; continue
        keep.append(line)
    if drop:
        shutil.copy(f, f + '.voor-nexfix'); open(f, 'w').writelines(keep)
        print(f'   {f}: {drop} blinde rondes weggehaald')
PY
chown -R mm:mm $ROOT/run_*

echo "== 4/4 bots weer starten"
systemctl start $UNITS
sleep 3; systemctl is-active $UNITS | paste -sd' '
echo "Klaar. Na 5-10 minuten moeten er weer vullingen binnenkomen."
