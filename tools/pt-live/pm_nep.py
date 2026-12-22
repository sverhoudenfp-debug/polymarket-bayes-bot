"""Nagemaakte Polymarket voor tests: een echte webserver op deze computer waar de officiele software tegen praat.
Controleert handtekeningen, houdt saldo en aandelen bij, en kan op commando elke storing naspelen."""
import base64
import hashlib
import hmac
import json
import time
from decimal import Decimal as D

from aiohttp import web
from eth_account import Account
from eth_account.messages import encode_typed_data

E6 = 10 ** 6
SECRET = base64.urlsafe_b64encode(b"nep-geheim-voor-tests-1234567890").decode()


class Nep:
    def __init__(self, signer, wallet, tokens, rate="0.05", units=False):
        self.signer, self.wallet, self.tokens, self.rate, self.units = signer, wallet, tokens, rate, units
        self.cond = "0x01" + "ab" * 30 + "00"
        self.cash, self.have = 100 * E6, {t: 0 for t in tokens}
        self.asks, self.bids = {t: [(D("0.47"), D(100))] for t in tokens}, {t: [(D("0.45"), D(100))] for t in tokens}
        self.plan, self.orders, self.trades, self.posts, self.cancels = [], {}, [], [], 0
        self.deployed, self.closed_only, self.allow, self.allow_sell = True, False, 2 ** 256 - 1, 2 ** 256 - 1
        self.trade_status, self.hide, self.blind, self.unsettled, self.live_orders, self.down = "TRADE_STATUS_CONFIRMED", 0, 0, 0, [], 0
        self.env = None

    # ── ondertekening ──────────────────────────────────────────────────────
    def check(self, o):
        """Zelfde controle als Polymarket: klopt de handtekening bij precies deze order?"""
        from polymarket._internal.actions.orders import typed_data as T
        from polymarket._internal.actions.orders.types import UnsignedOrder
        cfg = self.env._config
        u = UnsignedOrder(chain_id=cfg.chain_id, builder=o["builder"], exchange_address=cfg.exchange_v3, expiration=int(o["expiration"]), maker=o["maker"], maker_amount=int(o["makerAmount"]),
                          metadata=o["metadata"], order_type="FOK", salt=int(o["salt"]), side=o["side"], signature_type=o["signatureType"], signer=o["signer"], taker_amount=int(o["takerAmount"]),
                          timestamp=int(o["timestamp"]), token_id=o["tokenId"], protocol_version="3")
        td = T.build_order_typed_data(u)
        who = Account.recover_message(encode_typed_data(full_message=td), signature=o["signature"][:132])
        std = encode_typed_data(full_message=T._build_standard_typed_data(u, protocol_version="3"))
        from eth_utils import keccak
        return who.lower() == self.signer.lower(), "0x" + keccak(b"\x19" + std.version + std.header + std.body).hex()

    async def auth(self, q):
        body = (await q.read()).decode()
        msg = q.headers.get("POLY_TIMESTAMP", "") + q.method + q.path + body
        want = base64.urlsafe_b64encode(hmac.new(base64.urlsafe_b64decode(SECRET), msg.encode(), hashlib.sha256).digest()).decode()
        return hmac.compare_digest(want, q.headers.get("POLY_SIGNATURE", "")) and q.headers.get("POLY_API_KEY") == "nep"

    # ── orders ─────────────────────────────────────────────────────────────
    def match(self, o, kind, oid):
        """Vult tegen het boek; past saldo en aandelen aan. Geeft (aandelen, dollars) of None."""
        t, buy, mk, tk = o["tokenId"], o["side"] == "BUY", D(o["makerAmount"]) / E6, D(o["takerAmount"]) / E6
        lim = mk / tk if buy else tk / mk
        n = usd = D(0); parts = []; book = self.asks[t] if buy else self.bids[t]; left = mk; new = []
        for p, s in book:
            ok = (p <= lim + D("0.0001") if buy else p >= lim - D("0.0001")) and left > D("0.0001")
            x = min(s, left / p if buy else left) if ok else D(0)
            if x: n += x; usd += x * p; left -= x * p if buy else x; parts.append((p, x))
            if s - x > 0: new.append((p, s - x))
        if not n or (kind == "FOK" and left > D("0.0001")): return None
        fee = sum((x * D(self.rate) * p * (1 - p) for p, x in parts), D(0))
        if buy and self.cash < int((usd + fee) * E6): return "geld"
        if not buy and self.have[t] - self.unsettled < int(n * E6): return "geld"
        self.asks[t], self.bids[t] = (new, self.bids[t]) if buy else (self.asks[t], new)
        self.cash += int(-(usd + fee) * E6) if buy else int((usd - fee) * E6)
        self.have[t] += int(n * E6) * (1 if buy else -1)
        n = n.quantize(D("0.000001"))
        self.trades.append({"id": f"tr{len(self.trades)}", "taker_order_id": oid, "market": self.cond, "asset_id": t, "side": o["side"], "size": self.u(n), "fee_rate_bps": "0",
                            "price": str(parts[-1][0]), "status": self.trade_status, "match_time": str(int(time.time())), "last_update": str(int(time.time())), "outcome": "Up", "bucket_index": 0,
                            "owner": "nep", "maker_address": self.wallet, "transaction_hash": "0x" + "1" * 64, "trader_side": "TAKER",
                            "maker_orders": [{"order_id": "m", "owner": "x", "maker_address": "0x" + "2" * 40, "matched_amount": self.u(x), "price": str(p), "fee_rate_bps": "0", "asset_id": t, "outcome": "Up", "side": "SELL"} for p, x in parts]})
        return n, usd

    def u(self, x): return str(int(x * E6)) if self.units else str(x.normalize() if x else 0)

    async def post(self, q):
        if not await self.auth(q): return web.json_response({"error": "Unauthorized/Invalid api key"}, status=401)
        j = await q.json(); o, kind = j["order"], j["orderType"]; ok, oid = self.check(o); self.posts.append((kind, o, oid))
        if not ok: return web.json_response({"error": "invalid signature"}, status=400)
        if oid in self.orders: return web.json_response({"error": f"order {oid} is invalid. Duplicated."}, status=400)
        act = self.plan.pop(0) if self.plan else "ok"
        err = lambda st, m, **k: web.json_response({"error": m, **k}, status=st)
        if act == "weg_voor": q.transport.close(); return web.Response()
        if act == "herstart": return err(425, "Too Early")
        if act == "cancel_only": return err(503, "Trading is currently cancel-only. New orders are not accepted, but cancels are allowed.")
        if act == "druk": return err(429, "Too Many Requests")
        if act == "timeout_zeker": return err(500, "order timed out")
        if act == "500": return err(500, "internal error")
        if act == "geblokkeerd": return err(400, f"'{self.wallet}' address banned")
        if act == "raar": return web.Response(text="<html>oeps</html>", content_type="text/html")
        r = self.match(o, kind, oid)
        rec = {"id": oid, "status": "ORDER_STATUS_MATCHED", "owner": "nep", "maker_address": self.wallet, "market": self.cond, "asset_id": o["tokenId"], "side": o["side"], "original_size": "5", "size_matched": "0",
               "price": "0.5", "outcome": "Up", "expiration": "0", "order_type": kind, "associate_trades": [], "created_at": int(time.time())}
        if r == "geld": return err(400, "not enough balance / allowance")
        if r is None:
            if act != "weg_na": return err(400, "order couldn't be fully filled. FOK orders are fully filled or killed." if kind == "FOK" else "no orders found to match with FAK order. FAK orders are partially filled or killed if no match is found.")
            rec["status"] = "ORDER_STATUS_CANCELED"; self.orders[oid] = rec; q.transport.close(); return web.Response()
        n, usd = r; rec["size_matched"] = str(n); self.orders[oid] = rec
        if act == "weg_na": q.transport.close(); return web.Response()
        if act == "500_na": return err(500, "internal error")
        if act == "delayed": return web.json_response({"success": True, "errorMsg": "", "orderID": oid, "status": "delayed", "makingAmount": "", "takingAmount": ""})
        mk, tk = (usd, n) if o["side"] == "BUY" else (n, usd)
        if act == "ander_nummer": oid = "0x" + "9" * 64
        return web.json_response({"success": True, "errorMsg": "", "orderID": oid, "status": "matched", "makingAmount": self.u(mk), "takingAmount": self.u(tk), "transactionsHashes": ["0x" + "1" * 64], "tradeIDs": [self.trades[-1]["id"]]})

    async def data(self, q):
        if self.down: self.down -= 1; return web.json_response({"error": "stuk"}, status=500)
        if q.path != "/auth/api-key" and not await self.auth(q): return web.json_response({"error": "Unauthorized/Invalid api key"}, status=401)
        p = q.path
        if p == "/auth/ban-status/closed-only": return web.json_response({"closed_only": self.closed_only})
        if p == "/data/orders": return web.json_response({"data": self.live_orders, "next_cursor": "LTE=", "limit": 100, "count": 0})
        if p.startswith("/data/order/"):
            o = self.orders.get(p.rsplit("/", 1)[1])
            if self.blind or o is None: return web.json_response({"error": "Order not found"}, status=404)
            return web.json_response(o)
        if p == "/data/trades":
            if self.hide: self.hide -= 1; return web.json_response({"data": [], "next_cursor": "LTE=", "limit": 100, "count": 0})
            d = [{**t, "status": self.trade_status} for t in self.trades if t["asset_id"] == q.query.get("asset_id", t["asset_id"])]
            return web.json_response({"data": d, "next_cursor": "LTE=", "limit": 100, "count": len(d)})
        if p == "/balance-allowance/update": return web.Response(text="")
        if p == "/balance-allowance":
            t = q.query.get("token_id"); cfg = self.env._config
            assert (q.query["asset_type"] == "COLLATERAL") == (t is None) and (t is None or q.query["asset_type"] == "CONDITIONAL-V2")
            return web.json_response({"balance": str(self.cash if t is None else self.have[t]), "allowances": {cfg.exchange_v3: str(self.allow if t is None else self.allow_sell)}})
        return web.json_response({"error": "onbekend " + p}, status=404)

    async def cancel(self, q):
        self.cancels += 1; ids = [o["id"] for o in self.live_orders]; self.live_orders = []
        return web.json_response({"canceled": ids, "not_canceled": {}})

    def app(self):
        a = web.Application()
        creds = {"apiKey": "nep", "secret": SECRET, "passphrase": "x"}
        async def make(q): return web.json_response(creds)
        async def keys(q): return web.json_response({"apiKeys": ["nep"]})
        async def dep(q): return web.json_response({"deployed": self.deployed})
        async def bytok(q): return web.json_response({"condition_id": self.cond})
        async def market(q): return web.json_response({"mts": 0.01, "nr": False, "t": [{"t": t, "o": "Up"} for t in self.tokens], "fd": {"r": float(self.rate), "e": 1, "to": True}})
        a.add_routes([web.post("/auth/api-key", make), web.get("/auth/api-keys", keys), web.get("/deployed", dep), web.get("/markets-by-token/{t}", bytok), web.get("/clob-markets/{c}", market),
                      web.post("/order", self.post), web.delete("/{x:.*}", self.cancel), web.get("/{x:.*}", self.data)])
        return a
