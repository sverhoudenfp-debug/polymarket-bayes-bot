#!/usr/bin/env bash
# Market-maker-bot (dexorynlabs) — PAPIERTEST, dag en nacht, op een eigen kleine server (Ubuntu/Debian).
#
# Draait twee versies naast elkaar, allebei MODE=paper (echte marktprijzen, nepgeld, GEEN sleutels, GEEN orders):
#   A = standaardinstellingen
#   B = BS_WEIGHT=1, QUOTE_H_CENTS=5, REPRICE_THR_CENTS=4 (beste instelling uit de README)
# en een eenvoudige statuspagina op poort 8080 (http://<server-ip>:8080).
#
# Gebruik (als root op de server):
#   curl -sSL https://raw.githubusercontent.com/sverhoudenfp-debug/polymarket-bayes-bot/main/tools/mm-vps/setup.sh | bash
#
# De bot-code is vastgezet op de versie die is nagekeken (commit 69c963c), zodat latere wijzigingen
# in de repo van de maker niet ongezien meekomen.
set -euo pipefail

REPO=https://github.com/dexorynlabs/polymarket-trading-bots.git
COMMIT=69c963c54f1d2577fb0c538d0144033a0cddd95d
ROOT=/opt/mm
SRC=$ROOT/polymarket-trading-bots/market-maker-bot

if [ "$(id -u)" -ne 0 ]; then echo "Start dit als root (of met sudo)."; exit 1; fi

echo "== 1/5 benodigde programma's installeren"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq build-essential pkg-config curl git python3 ca-certificates >/dev/null

# kleine servers (1 GB geheugen): 2 GB wisselgeheugen, anders loopt het bouwen vast
if [ "$(awk '/MemTotal/{print $2}' /proc/meminfo)" -lt 1900000 ] && ! swapon --show | grep -q /swapfile; then
  echo "   (klein geheugen: 2 GB wisselgeheugen aanmaken)"
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

echo "== 2/5 aparte gebruiker 'mm' (de bot draait niet als root)"
id mm >/dev/null 2>&1 || useradd -m -s /bin/bash mm
mkdir -p $ROOT && chown mm:mm $ROOT

echo "== 3/5 Rust installeren en de bot bouwen (duurt ±5-10 minuten)"
sudo -u mm -H bash -lc "
  set -e
  [ -x ~/.cargo/bin/cargo ] || curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal >/dev/null
  source ~/.cargo/env
  cd $ROOT
  [ -d polymarket-trading-bots ] || git clone -q $REPO
  cd polymarket-trading-bots && git fetch -q origin && git checkout -q $COMMIT
  cd market-maker-bot && cargo build --release 2>&1 | tail -1
"

echo "== 4/5 twee papier-versies instellen (A en B)"
for v in a b; do
  mkdir -p $ROOT/run_$v
  cp $SRC/.env.example $ROOT/run_$v/.env
  # papier, en blijven draaien (systemd start hem opnieuw als hij na RUN_HOURS stopt)
  sed -i 's/^MODE=.*/MODE=paper/; s/^RUN_HOURS=.*/RUN_HOURS=720/' $ROOT/run_$v/.env
done
sed -i 's/^BS_WEIGHT=.*/BS_WEIGHT=1/; s/^QUOTE_H_CENTS=.*/QUOTE_H_CENTS=5/; s/^REPRICE_THR_CENTS=.*/REPRICE_THR_CENTS=4/' $ROOT/run_b/.env
# veiligheid: in papiermodus horen er nooit sleutels in te staan
for v in a b; do grep -q '^POLYGON_PRIVATE_KEY=$' $ROOT/run_$v/.env || { echo "STOP: er staat een sleutel in run_$v/.env"; exit 1; }; done
chown -R mm:mm $ROOT

cat > $ROOT/status.py <<'PY'
#!/usr/bin/env python3
# Maakt elke minuut /opt/mm/www/index.html: stand van A en B (alle sessies opgeteld).
import glob, json, html, time, os
os.makedirs('/opt/mm/www', exist_ok=True)
def load(v):
    rows = []
    for f in sorted(glob.glob(f'/opt/mm/run_{v}/logs/*/windows.jsonl')):
        for line in open(f):
            try: rows.append(json.loads(line))
            except Exception: pass
    return rows
def summ(rows):
    n = len(rows); pnl = sum(r.get('pnl', 0) for r in rows)
    return dict(n=n, pnl=pnl, per=(pnl / n if n else 0), win=sum(r['pnl'] > 0 for r in rows), loss=sum(r['pnl'] < 0 for r in rows),
                flat=sum(r['pnl'] == 0 for r in rows), cost=sum(r.get('cost', 0) for r in rows), reb=sum(r.get('reb_est') or 0 for r in rows))
while True:
    out = []
    for v, name in (('a', 'A — standaard'), ('b', 'B — beste instelling (BS 1, h 5¢, reprice 4¢)')):
        rows = load(v); s = summ(rows)
        last = ''.join(f"<tr><td>{len(rows) - i}</td><td>{'UP' if r.get('up') else 'DOWN'}</td><td>${r.get('cost', 0):.2f}</td><td class={'p' if r['pnl'] > 0 else 'n' if r['pnl'] < 0 else ''}>{r['pnl']:+.2f}</td></tr>"
                       for i, r in enumerate(reversed(rows[-15:])))
        out.append(f"""<section><h2>{html.escape(name)}</h2>
<p class=big><b class={'p' if s['pnl'] >= 0 else 'n'}>{s['pnl']:+.2f} USD</b> over {s['n']} markten ({s['per']:+.2f} per markt)</p>
<p>{s['win']} gewonnen · {s['loss']} verloren · {s['flat']} gelijk · ingezet ${s['cost']:,.2f} · niet meegeteld: maker-vergoeding ±${s['reb']:.2f}</p>
<table><tr><th>#</th><th>winnaar</th><th>ingezet</th><th>resultaat</th></tr>{last}</table></section>""")
    page = f"""<!doctype html><meta charset=utf-8><meta http-equiv=refresh content=60><title>Market-maker papiertest</title>
<style>body{{font:15px system-ui;background:#0f1115;color:#e8e8e8;max-width:980px;margin:24px auto;padding:0 16px}}
section{{background:#171a21;border-radius:10px;padding:16px 20px;margin:16px 0}}h2{{margin:0 0 6px;font-size:17px}}
.big{{font-size:22px;margin:4px 0}}.p{{color:#3ddc84}}.n{{color:#ff6b6b}}table{{border-collapse:collapse;width:100%;font-size:13px}}
td,th{{padding:4px 8px;border-bottom:1px solid #262a33;text-align:left}}small{{color:#9aa0a6}}</style>
<h1>Market-maker-bot · papiertest (nepgeld)</h1><small>Bijgewerkt {time.strftime('%Y-%m-%d %H:%M UTC', time.gmtime())} · ververst elke minuut · BTC 5-minutenmarkten · 10 aandelen per order</small>
{''.join(out)}"""
    open('/opt/mm/www/index.html.tmp', 'w').write(page); os.replace('/opt/mm/www/index.html.tmp', '/opt/mm/www/index.html')
    time.sleep(60)
PY
chown mm:mm $ROOT/status.py

echo "== 5/5 laten draaien als dienst (start vanzelf opnieuw, ook na een herstart van de server)"
for v in a b; do
cat > /etc/systemd/system/mm-$v.service <<EOF
[Unit]
Description=market-maker-bot papiertest $v
After=network-online.target
Wants=network-online.target
[Service]
User=mm
WorkingDirectory=$ROOT/run_$v
ExecStart=$SRC/target/release/mm_v2
Restart=always
RestartSec=10
[Install]
WantedBy=multi-user.target
EOF
done
cat > /etc/systemd/system/mm-status.service <<EOF
[Unit]
Description=statuspagina papiertest
[Service]
User=mm
ExecStart=/usr/bin/python3 $ROOT/status.py
Restart=always
[Install]
WantedBy=multi-user.target
EOF
cat > /etc/systemd/system/mm-web.service <<EOF
[Unit]
Description=statuspagina op poort 8080
[Service]
User=mm
WorkingDirectory=$ROOT/www
ExecStartPre=/bin/mkdir -p $ROOT/www
ExecStart=/usr/bin/python3 -m http.server 8080 --directory $ROOT/www
Restart=always
[Install]
WantedBy=multi-user.target
EOF
mkdir -p $ROOT/www && chown -R mm:mm $ROOT/www
systemctl daemon-reload
systemctl enable --now mm-a mm-b mm-status mm-web >/dev/null
command -v ufw >/dev/null && ufw status | grep -q active && ufw allow 8080/tcp >/dev/null || true

sleep 3
IP=$(curl -s -4 https://ifconfig.me || hostname -I | awk '{print $1}')
echo
echo "KLAAR. Beide papier-versies draaien (geen sleutels, geen echte orders)."
systemctl is-active mm-a mm-b mm-status mm-web | paste -sd' '
echo "Statuspagina: http://$IP:8080   (eerste uitslag na ±10 minuten)"
