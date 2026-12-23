#!/usr/bin/env bash
# Zet de vooraf-bot op de server. Bot 3 en de tests met nepgeld blijven ongemoeid. Opnieuw uitvoeren = bijwerken.
#   installeer_vooraf.sh <versie>
set -euo pipefail
V="${1:?versie ontbreekt}"; D=/opt/predictfun-live/bot3-work; S=predictfun-vooraf; T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
[[ "$V" =~ ^[0-9a-f]{40}$ ]] || { echo "Verkeerde versie."; exit 1; }
echo "1/4 Bestanden ophalen en controleren..."
cd "$T"; cat > SOMMEN <<'EOF'
7fa808ead7dbcf35654f37e0cdaa56dd3703b74247858babbd18abe21ab9766f  vooraf.py
d6dcc18bae351b9d5717b72d407bae1bb2fc0e9a382c6bfd4f0f8ee79e37a65b  vooraf_tg.py
e1d1598226003fce85862d0023342672d2659f393ea9f8b6d542b6da0c7d4aec  vooraf_main.py
239863fe944f58be52d6bbef1afffab986b96ee0fb207ad5524cdf7f5c25a48d  pair_live.py
4636bc0befe4bcc2fa1146f41434755500306c08f1bde949ede2ce11e68c2e45  pm_store.py
acd11292181e56fe953c01806aedce0c06e663c48f7628fbbcbbe523fef91617  nieuw.py
32b9d10f8ac9d1d085532120e9bb77c9a9551f4948da3566bbfef5749633464b  lab.py
f65bc5a8a284cfae9c582c0a2fefc52dd45447a9bf3a7e41ac580dd0f8438fbc  dash_push.py
c67a081dae1422a6d2be3b45f9f7da5a751b12b956612f079b48b328cdf54a39  predictfun-vooraf.service
EOF
while read -r _ f; do curl -fsS --retry 3 -o "$f" "https://raw.githubusercontent.com/sverhoudenfp-debug/polymarket-bayes-bot/$V/tools/pt-live/$f"; done < SOMMEN
sha256sum -c --quiet SOMMEN
echo "2/4 Installeren..."
B=/opt/predictfun-live/backups/voor-vooraf-$(date +%Y%m%d-%H%M%S); mkdir -p "$B"
systemctl stop $S 2>/dev/null || true
for f in *.py; do [ -f "$D/$f" ] && cp -p "$D/$f" "$B/"; install -m 644 "$f" "$D/$f"; done
install -m 644 $S.service /etc/systemd/system/$S.service; systemctl daemon-reload
mkdir -p -m 700 "$D/.state/vooraf"
cd "$D"; .venv/bin/python -m py_compile vooraf.py vooraf_tg.py vooraf_main.py pair_live.py
[ -f .state/STOP ] || { echo "Let op: de noodstop van Bot 3 staat niet aan. Zolang dat zo is, kan de nieuwe bot niet met echt geld kopen."; }
echo "3/4 Telegram..."
if [ ! -f .state/vooraf/toegang.json ] || [ ! -f .state/vooraf/telegram_code ]; then
  [ -t 0 ] && .venv/bin/python vooraf_main.py --instellen || { echo "Telegram-code en wachtwoord ontbreken nog."; echo "KLAAR-ZONDER-TELEGRAM"; exit 0; }
fi
echo "4/4 Controleren (duurt tot 20 seconden, er wordt niets gekocht)..."
.venv/bin/python vooraf_main.py --controle || echo "Niet alles is in orde; de bot start wel, op nepgeld en pauze."
systemctl enable --now $S; systemctl restart predictfun-dash; sleep 6
systemctl is-active --quiet $S && echo "GELUKT: de bot draait. Open hem in Telegram." || { journalctl -u $S -n 15 --no-pager; echo "MISLUKT"; exit 1; }
