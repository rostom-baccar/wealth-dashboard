#!/usr/bin/env python3
"""Parse Livret A / PEA / PEE PDFs, and LCL's Livret A web page if saved, into structured history JSON (gitignored inputs)."""
from __future__ import annotations

import json
import re
import sys
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from html.parser import HTMLParser
from pathlib import Path

try:
    from pypdf import PdfReader
except ImportError:
    import subprocess
    subprocess.check_call([sys.executable, "-m", "pip", "install", "pypdf", "-q"])
    from pypdf import PdfReader

ROOT = Path(__file__).resolve().parents[1]
PRIV = ROOT / "data" / "private"
OUT = ROOT / "data" / "history.json"

ISIN_MAP = {
    "IE0002XZSHO1": "WPEA",
    "FR001400ZGR7": "PNAS",
    "FR0013412012": "PAASI",
}


def pdf_text(path: Path) -> str:
    return "\n".join((p.extract_text() or "") for p in PdfReader(str(path)).pages)


def parse_amt(s: str) -> float:
    s = s.strip().replace("\xa0", " ").replace(" ", "")
    # French: 3.400,00 or 3400,00
    if "," in s:
        s = s.replace(".", "").replace(",", ".")
    return float(s)


def is_interest(label: str) -> bool:
    """The yearly interest line, credited on 31 December."""
    return bool(re.search(r"\bINT[EÉ]R[EÊ]TS\b", label.upper()))


def livret_day(day: str, balance: float, interest: dict) -> dict:
    """`interest` is the part of the day's change paid by the bank, so that it is not counted as savings."""
    return {"date": day, "balance": balance, **({"interest": interest[day]} if day in interest else {})}


def parse_livret_a(path: Path) -> dict:
    """Closing balance of each statement, and the balance after every movement: {date, balance, interest?}.

    Amounts are credits or debits depending on their column, so this reads the page layout.
    A statement repeats its period on each page. Every statement must add up to its closing balance.
    """
    lines = []
    for page in PdfReader(str(path)).pages:
        lines += (page.extract_text(extraction_mode="layout") or "").split("\n")

    periods, daily = [], []
    interest: dict = {}
    start = end = opening = None
    balance = 0.0
    credit_col = None
    moves = []
    amount_at_end = r"(?<!\d)(\d{1,3}(?: \d{3})*,\d{2})\s*$"
    for line in lines:
        m = re.search(r"du\s+(\d{2}\.\d{2}\.\d{4})\s+au\s+(\d{2}\.\d{2}\.\d{4})", line)
        if m:
            start, end = (datetime.strptime(d, "%d.%m.%Y").date() for d in m.groups())
            continue
        if "DEBIT" in line and "CREDIT" in line:
            credit_col = line.index("CREDIT")
            continue
        amt = re.search(amount_at_end, line)
        if not amt or start is None:
            continue
        value = parse_amt(amt.group(1))
        if "ANCIEN SOLDE" in line:
            opening = balance = value
            moves = []
        elif "SOLDE EN EUROS" in line:
            if opening is None or abs(balance - value) > 0.005:
                raise ValueError(f"{path.name}: statement to {end} adds up to {balance:.2f}, not {value:.2f}")
            periods.append({"from": start.strftime("%d-%m-%Y"), "to": end.strftime("%d-%m-%Y"), "balance": value})
            daily += moves + [{"date": end.isoformat(), "balance": value}]
            opening = None
        else:
            row = re.match(r"\s*(\d{2})\.(\d{2})\s+[A-Z]", line)
            if not row or opening is None or credit_col is None:
                continue
            day, month = int(row.group(1)), int(row.group(2))
            dates = [datetime(y, month, day).date() for y in {start.year, end.year}]
            # Rows carry no year. A few are booked a day before the period starts.
            moved = min(dates, key=lambda d: max((start - d).days, (d - end).days, 0))
            balance = round(balance + (value if amt.end(1) > credit_col else -value), 2)
            moves.append({"date": moved.isoformat(), "balance": balance})
            if is_interest(line):
                interest[moved.isoformat()] = value

    # Keep the last balance of each day.
    by_day = {d["date"]: d["balance"] for d in daily}
    return {
        "account": "livretA",
        "source": path.name,
        "periods": periods,
        "daily": [livret_day(d, b, interest) for d, b in sorted(by_day.items())],
        "latestBalanceFromPdf": periods[-1]["balance"] if periods else None,
        "firstPeriod": periods[0]["from"] if periods else None,
        "lastPeriod": periods[-1]["to"] if periods else None,
    }


def parse_pea_especes(path: Path) -> dict:
    """Extract PEA cash credits from Relevés espèces (glued-text patterns only)."""
    text = pdf_text(path)
    glued = re.sub(r"\s+", "", text)
    rows = []

    def ok(amt: float) -> bool:
        return 0 < amt <= 50_000

    for pat, label in [
        (r"(\d{2}/\d{2}/\d{4})VIRVIREMENTCREATIONCOMPTE([\d.]+,\d{2})", "CREATION COMPTE"),
        (r"(\d{2}/\d{2}/\d{4})VIRPEA(?:\d{2}/\d{2}/\d{4})?([\d.]+,\d{2})", "VIRPEA"),
        (r"(\d{2}/\d{2}/\d{4})VIRVirementdepuisBoursoBank(?:\d{2}/\d{2}/\d{4})?([\d.]+,\d{2})", "VIR BoursoBank"),
    ]:
        for m in re.finditer(pat, glued):
            amt = parse_amt(m.group(2))
            if ok(amt):
                rows.append({"date": m.group(1), "amount": amt, "label": label})

    rows.sort(key=lambda c: datetime.strptime(c["date"], "%d/%m/%Y"))
    funded = sum(c["amount"] for c in rows if c["amount"] >= 30)
    opened = next((c["date"] for c in rows if "CREATION" in c["label"].upper()), None)
    if not opened and rows:
        opened = rows[0]["date"]

    return {
        "account": "pea",
        "source": path.name,
        "openedAt": opened,
        "contributions": rows,
        "totalFundedExSmall": round(funded, 2),
        "totalAllCredits": round(sum(c["amount"] for c in rows), 2),
    }


def parse_pea_operations(path: Path) -> list[dict]:
    """PEA cash movements with the shares bought or sold: [{date, cash, security?, shares?}].

    Every statement must add up to its closing balance.
    """
    amount = r"(\d{1,3}(?:\.\d{3})*,\d{2})$"
    ops = []
    cash = 0.0
    for page in PdfReader(str(path)).pages:
        for raw in (page.extract_text(extraction_mode="layout") or "").split("\n"):
            line = re.sub(r"\s+", " ", raw).strip()
            if re.match(r"(?:\d{2}/\d{2}/\d{4} ANCIEN SOLDE|Solde au) ", line):
                cash = parse_amt(line.split(" ")[-1])
            elif re.search(r"nouveau solde", line, re.I):
                closing = parse_amt(line.split(" ")[-1])
                if abs(cash - closing) > 0.005:
                    raise ValueError(f"{path.name}: PEA cash adds up to {cash:.2f}, not {closing:.2f}")
            elif m := re.match(r"(\d{2}/\d{2}/\d{4}) (VIR|ACHAT|VENTE|Reprise)\b(.*?) " + amount, line):
                day, kind, middle, value = m.groups()
                move = parse_amt(value) * (-1 if kind == "ACHAT" else 1)
                cash = round(cash + move, 2)
                if kind == "Reprise":  # balance carried over to the new account number
                    continue
                op = {"date": datetime.strptime(day, "%d/%m/%Y").date().isoformat(), "cash": move}
                inline = re.match(r" ETRANGER (\d+) (.+)", middle)
                if inline:
                    op["shares"] = int(inline.group(1))
                    op["security"] = security_key(inline.group(2))
                ops.append(op)
            elif ops and (m := re.match(r"Nom ?de ?la ?valeur ?: ?(.+)", line)):
                ops[-1]["security"] = security_key(m.group(1))
            elif ops and (m := re.match(r"Quantité ?: ?(\d+)", line)):
                ops[-1]["shares"] = int(m.group(1)) * (1 if ops[-1]["cash"] < 0 else -1)
    return ops


def security_key(name: str) -> str:
    """Statements name the same fund in several ways."""
    compact = re.sub(r"[^A-Z0-9]", "", name.upper())
    for symbol, starts in {
        "WPEA": ("ISHSVIISMWSP", "ISMSWSP"),
        "PNAS": ("AMPNAS",),
        "PAASI": ("AMPEAASEM",),
    }.items():
        if compact.startswith(starts):
            return symbol
    return compact


class PageText(HTMLParser):
    """Visible text of a saved web page. Its scripts are skipped, never run."""

    def __init__(self) -> None:
        super().__init__()
        self.lines: list[str] = []
        self.hidden = 0

    def handle_starttag(self, tag, attrs):
        self.hidden += tag in ("script", "style", "noscript", "svg")

    def handle_endtag(self, tag):
        if tag in ("script", "style", "noscript", "svg") and self.hidden:
            self.hidden -= 1

    def handle_data(self, data):
        line = " ".join(data.split())
        if line and not self.hidden:
            self.lines.append(line)


MONTHS = ["janv", "févr", "mars", "avr", "mai", "juin", "juil", "août", "sept", "oct", "nov", "déc"]


def parse_livret_page(path: Path) -> dict:
    """Operations on LCL's Livret A web page: {"balance", "operations": [{date, label, amount}]}, newest first."""
    page = PageText()
    page.feed(path.read_text(encoding="utf-8"))
    text = "\n".join(page.lines)
    if "Opérations d'un compte épargne" not in text:
        raise ValueError(f"{path.name}: not an LCL savings account page")
    top = re.search(r"^Livret A\n(-?[\d ]+,\d{2}) €\nN° [^\n]+\n\(compte sélectionné\)", text, re.M)
    seen = re.search(r"Dernière connexion\nle \d{2}/(\d{2})/(\d{4})", text)
    if not top or not seen:
        raise ValueError(f"{path.name}: the Livret A is not the account shown")
    month_before, year = int(seen.group(1)), int(seen.group(2))
    operations = []
    for day, name, label, amount in re.findall(
        r"^(\d{1,2})\n(" + "|".join(MONTHS) + r")\.?\n([^\n]+)\n(-?[\d ]+,\d{2}) €$", text, re.M
    ):
        month = MONTHS.index(name) + 1
        # The list runs backwards, so a later month means the year before.
        year -= month > month_before
        month_before = month
        operations.append({"date": date(year, month, int(day)).isoformat(), "label": label, "amount": parse_amt(amount)})
    return {"balance": parse_amt(top.group(1)), "operations": operations}


def extend_livret(livret: dict, page: dict) -> None:
    """Add the days after the last statement, once the web page and the statement agree to the cent."""
    last = livret["daily"][-1]
    newer = [op for op in page["operations"] if op["date"] > last["date"]]
    balance = last["balance"]
    days: dict = {}
    interest = {op["date"]: op["amount"] for op in newer if is_interest(op["label"])}
    for op in reversed(newer):
        balance = round(balance + op["amount"], 2)
        days[op["date"]] = balance
    if balance != page["balance"]:
        raise ValueError(f"Livret A: operations lead to {balance}, the page shows {page['balance']}")
    livret["daily"] += [livret_day(d, b, interest) for d, b in days.items()]


def parse_pea_quotes(path: Path) -> list[dict]:
    """Fund prices on the securities account statements: [{date, security, shares, price}]."""
    quotes = []
    for page in PdfReader(str(path)).pages:
        text = re.sub(r"[ \xa0]+", " ", page.extract_text(extraction_mode="layout") or "")
        day = re.search(r"Valorisé au (\d{2}/\d{2}/\d{4})", text)
        if not day:
            continue
        for shares, isin, value in re.findall(
            r"(\d[\d ]*) [^\n(]+\(([A-Z]{2}[A-Z0-9]{10})\) \* [\d,]+ (\d{1,3}(?: \d{3})*,\d{2})", text
        ):
            count = int(shares.replace(" ", ""))
            quotes.append(
                {
                    "date": datetime.strptime(day.group(1), "%d/%m/%Y").date().isoformat(),
                    "security": ISIN_MAP.get(isin, isin),
                    "shares": count,
                    "price": round(parse_amt(value) / count, 4),
                }
            )
    return quotes


def check_share_counts(pea_ops: list[dict], quotes: list[dict]) -> None:
    """Stop when a securities statement holds other share counts than the cash statements imply."""
    for q in quotes:
        held = sum(
            op["shares"] for op in pea_ops
            if op.get("shares") and op["security"] == q["security"] and op["date"] <= q["date"]
        )
        if held != q["shares"]:
            raise ValueError(f"PEA {q['security']} on {q['date']}: {held} shares from trades, {q['shares']} on statement")


def pea_prices(pea_ops: list[dict], trades: list[dict], quotes: list[dict]) -> dict:
    """Known prices per fund: {security: [(day, price)]}.

    The trade notes give the market price. Cash divided by shares includes the broker's fee, so
    it only links a trade to its note, or stands in when a fund has no note at all.
    """
    noted: dict = defaultdict(dict)
    paid: dict = defaultdict(dict)
    pairs = []
    for i, op in enumerate(pea_ops):
        if not op.get("shares"):
            continue
        day = date.fromisoformat(op["date"])
        cost = abs(op["cash"] / op["shares"])
        paid[op["security"]][day] = cost
        for j, trade in enumerate(trades):
            if trade["price"] and trade["date"] == day.strftime("%d/%m/%Y"):
                gap = abs(trade["price"] / cost - 1)
                if gap < 0.01:
                    pairs.append((gap, i, j))
    # Closest pairs first, each trade note used once: two funds bought the same day can cost about the same.
    used_ops, used_trades = set(), set()
    for _gap, i, j in sorted(pairs):
        if i not in used_ops and j not in used_trades:
            used_ops.add(i)
            used_trades.add(j)
            noted[pea_ops[i]["security"]][date.fromisoformat(pea_ops[i]["date"])] = trades[j]["price"]
    for q in quotes:
        noted[q["security"]][date.fromisoformat(q["date"])] = q["price"]
    return {s: sorted((noted.get(s) or p).items()) for s, p in paid.items()}


def parse_pee_tranches(paths: list[Path]) -> dict:
    """PEE value by unlock year and date: {"2030": {"2025-06-01": 1000.0, "2025-12-31": 1010.0}}.

    The first date is the payment, 1 June five years before the unlock, at the amount paid in:
    the statement's value minus its gain, minus what earlier payments had put in.
    """
    rows = set()
    gains: dict = {}
    for path in paths:
        if not path.exists():
            continue
        company = asof = None
        for page in PdfReader(str(path)).pages:
            text = re.sub(r"[ \xa0]+", " ", page.extract_text(extraction_mode="layout") or "")
            m = re.search(r"Entreprise ?:\s*([^\n]+)", text)
            if m:
                company = re.sub(r"[^a-z]", "", m.group(1).lower())[:4]
            m = re.search(r"épargne (?:retraite )?au (\d{2}/\d{2}/\d{4})", text)
            if m:
                asof = datetime.strptime(m.group(1), "%d/%m/%Y").date().isoformat()
            if not asof:
                continue
            m = re.search(r"dont \+/- value de ([+-]) ?([\d ]+,\d{2})", text) or re.search(
                r"(?m)^ ?([+-]) ?(\d[\d ]*,\d{2}) €", text
            )
            if m and (asof, company) not in gains:
                gains[(asof, company)] = parse_amt(m.group(2)) * (-1 if m.group(1) == "-" else 1)
            for year, parts, value in re.findall(r"01/06/(\d{4}) (\d+,\d+) (\d[\d ]*,\d{2})", text):
                rows.add((asof, company, year, parts, value))
    tranches: dict = {}
    for asof, _company, year, _parts, value in rows:
        by_date = tranches.setdefault(year, {})
        by_date[asof] = round(by_date.get(asof, 0) + parse_amt(value), 2)
    invested: dict = {}
    for asof, company in sorted(gains):
        values: dict = defaultdict(float)
        for row_asof, row_company, year, _parts, value in rows:
            if (row_asof, row_company) == (asof, company):
                values[year] += parse_amt(value)
        paid = invested.setdefault(company, {})
        new = [y for y in values if y not in paid]
        if len(new) == 1:
            paid[new[0]] = sum(values.values()) - gains[(asof, company)] - sum(paid.values())
            by_date = tranches[new[0]]
            start = f"{int(new[0]) - 5}-06-01"
            by_date[start] = round(by_date.get(start, 0) + paid[new[0]], 2)
    return {y: dict(sorted(v.items())) for y, v in sorted(tranches.items())}


def interpolate(points: list[tuple[date, float]], day: date) -> float:
    """Straight line between known values, flat before the first and after the last."""
    before = [p for p in points if p[0] <= day]
    after = [p for p in points if p[0] >= day]
    if not before:
        return after[0][1]
    if not after or before[-1][0] == after[0][0]:
        return before[-1][1]
    (d0, v0), (d1, v1) = before[-1], after[0]
    return v0 + (v1 - v0) * (day - d0).days / (d1 - d0).days


def build_net_worth(livret: dict, pea_ops: list[dict], prices: dict, pee_tranches: dict) -> list[dict]:
    """Net worth from the statements: [{date, nw, src: "statement"}], up to the last known Livret A balance.

    Livret A, PEA cash and share counts are exact. Shares are valued at the prices on the
    trade notes and securities statements, on a straight line between them. The PEE is on a
    straight line between the amount paid in and its statements. The LDDS is not tracked.
    """
    daily = [(date.fromisoformat(d["date"]), d["balance"]) for d in livret.get("daily") or []]
    if not daily:
        return []
    first, last = daily[0][0], daily[-1][0]

    def pea_at(day: date) -> float:
        done = [op for op in pea_ops if date.fromisoformat(op["date"]) <= day]
        shares: dict = defaultdict(int)
        for op in done:
            if op.get("shares"):
                shares[op["security"]] += op["shares"]
        return sum(op["cash"] for op in done) + sum(
            n * interpolate(prices[s], day) for s, n in shares.items() if n
        )

    def pee_at(day: date) -> float:
        return sum(
            interpolate([(date.fromisoformat(d), v) for d, v in values.items()], day)
            for unlock, values in pee_tranches.items()
            if day >= date(int(unlock) - 5, 6, 1)
        )

    days = {d for d, _ in daily}
    days |= {date.fromisoformat(op["date"]) for op in pea_ops}
    days |= {date(int(y) - 5, 6, 1) for y in pee_tranches}
    # Month ends keep quiet periods flat instead of sloping to the next movement.
    days |= {date(y, m, 1) - timedelta(days=1) for y in range(first.year, last.year + 2) for m in range(1, 13)}
    livret_at = lambda day: [b for d, b in daily if d <= day][-1]  # noqa: E731
    return [
        {"date": d.isoformat(), "nw": round(livret_at(d) + pea_at(d) + pee_at(d), 2), "src": "statement"}
        for d in sorted(days)
        if first <= d <= last
    ]


def parse_avis_operes(path: Path) -> dict:
    trades = []
    for page in PdfReader(str(path)).pages:
        t = page.extract_text() or ""
        mdate = re.search(r"le\s+(\d{2}/\d{2}/\d{4})", t)
        if not mdate:
            continue
        if re.search(r"\bACHAT\b", t):
            side = "buy"
        elif re.search(r"\bVENTE\b", t):
            side = "sell"
        else:
            continue
        isin_m = re.search(r"Code ISIN\s*:\s*([A-Z0-9]+)", t)
        cours_m = re.search(r"Cours exécuté\s*:\s*([\d,]+)\s*EUR", t)
        qty_m = re.search(r"(\d{1,5})\s+((?:IS\.|AM\.)[^\n]{5,60})", t)
        isin = isin_m.group(1) if isin_m else None
        trades.append(
            {
                "date": mdate.group(1),
                "side": side,
                "isin": isin,
                "symbol": ISIN_MAP.get(isin or "", isin),
                "qty": int(qty_m.group(1)) if qty_m else None,
                "name": (qty_m.group(2).strip()[:60] if qty_m else None),
                "price": float(cours_m.group(1).replace(",", ".")) if cours_m else None,
            }
        )

    # Deduplicate identical page parses
    seen = set()
    uniq = []
    for tr in trades:
        k = (tr["date"], tr["side"], tr["isin"], tr["qty"], tr["price"])
        if k in seen:
            continue
        seen.add(k)
        uniq.append(tr)
    uniq.sort(key=lambda t: datetime.strptime(t["date"], "%d/%m/%Y"))
    return {"account": "pea", "source": path.name, "trades": uniq}


def parse_pee(paths: list[Path]) -> dict:
    """Extract employer PEE totals. PDFs often bundle several employers."""
    employers = {}
    for path in paths:
        if not path.exists():
            continue
        text = pdf_text(path)
        ents = [(m.start(), m.group(1).strip()) for m in re.finditer(r"Votre Entreprise\s*:\s*([^\n]+)", text)]
        bruts = [
            (m.start(), parse_amt(m.group(1)))
            for m in re.finditer(r"MONTANT TOTAL BRUT\s*([\d\s\xa0]+,\d{2})", text)
        ]
        # In Epsor PDFs the gross total often appears *before* "Votre Entreprise"
        # → pair each enterprise with the nearest preceding brut.
        for i, (pos, name) in enumerate(ents):
            preceding = [(bp, b) for (bp, b) in bruts if bp < pos]
            gross = preceding[-1][1] if preceding else None
            end = ents[i + 1][0] if i + 1 < len(ents) else len(text)
            chunk = text[max(0, pos - 400) : end]
            disp = re.findall(r"(\d{2}/\d{2}/20[2-3]\d)", chunk)
            disp_dates = []
            for d in disp:
                if d not in disp_dates:
                    disp_dates.append(d)
            prev = employers.get(name)
            if prev and (prev.get("gross") or 0) >= (gross or 0):
                continue
            employers[name] = {
                "name": name,
                "gross": gross,
                "availabilityDates": disp_dates[:12],
                "source": path.name,
            }
    total = round(sum(e["gross"] or 0 for e in employers.values()), 2)
    return {"account": "pee", "employers": list(employers.values()), "totalGross": total}


def main() -> None:
    PRIV.mkdir(parents=True, exist_ok=True)
    history = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "livretA": None,
        "pea": {"cash": None, "trades": None},
        "pee": None,
    }
    liv = PRIV / "livret_A.pdf"
    if liv.exists():
        history["livretA"] = parse_livret_a(liv)
        print("Livret A:", history["livretA"]["firstPeriod"], "→", history["livretA"]["lastPeriod"],
              "latestPdfBal", history["livretA"]["latestBalanceFromPdf"])
        page = PRIV / "livret_A_operations.html"
        if page.exists():
            extend_livret(history["livretA"], parse_livret_page(page))
            print("Livret A web page: up to", history["livretA"]["daily"][-1]["date"])

    pea_cash = PRIV / "pea_releves_espece.pdf"
    if pea_cash.exists():
        history["pea"]["cash"] = parse_pea_especes(pea_cash)
        history["pea"]["operations"] = parse_pea_operations(pea_cash)
        c = history["pea"]["cash"]
        print("PEA opened", c["openedAt"], "funded≥30€", c["totalFundedExSmall"],
              "n contrib", len(c["contributions"]))

    avis = PRIV / "avis_d_operes.pdf"
    pea_mix = PRIV / "pea.pdf"
    quotes = parse_pea_quotes(pea_mix) if pea_mix.exists() else []
    if avis.exists():
        history["pea"]["trades"] = parse_avis_operes(avis)
        print("PEA trades", len(history["pea"]["trades"]["trades"]))

    pee_paths = [PRIV / "pee_epsor_amob.pdf", PRIV / "pee_epsor_veepee.pdf"]
    history["pee"] = parse_pee(pee_paths)
    print("PEE total", history["pee"]["totalGross"], "employers",
          [e["name"] for e in history["pee"]["employers"]])

    ops = history["pea"].get("operations") or []
    check_share_counts(ops, quotes)
    prices = pea_prices(ops, (history["pea"]["trades"] or {}).get("trades") or [], quotes)
    history["netWorth"] = build_net_worth(history["livretA"] or {}, ops, prices, parse_pee_tranches(pee_paths))
    if history["netWorth"]:
        print("Net worth from statements:", history["netWorth"][0]["date"], "→", history["netWorth"][-1]["date"],
              len(history["netWorth"]), "points")

    OUT.write_text(json.dumps(history, indent=2, ensure_ascii=False))
    print("Wrote", OUT)


if __name__ == "__main__":
    main()
