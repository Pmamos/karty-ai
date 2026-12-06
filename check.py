"""Sprawdza karty: limity długości (karta musi się zmieścić na ekranie telefonu), id, odpowiedzi, odnośniki.
Uruchom:  python check.py   (z folderu karty/)"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).parent / "cards"
LIMITS = {"q": 200, "t": 260, "opt": 95, "why": 170, "a": 260}
WORST_AFTER_ANSWER = 640   # pytanie + dobra + zła odpowiedź + „dlaczego kusiło” + wyjaśnienie
TYPES = {"intro", "bridge", "guess", "case", "vs", "why"}
# Poprawna odpowiedź nie może się zdradzać długością (hinge-question-designer: „najdłuższa zwykle jest dobra”)
OK_MAX_RATIO = 1.2      # poprawna najwyżej o 20% dłuższa od najdłuższej złej
OK_MIN_RATIO = 0.5      # i nie dwa razy krótsza od najkrótszej złej
OK_LONGEST_SHARE = 0.45 # w ilu pytaniach (najwyżej) poprawna może być najdłuższa
OK_SHORTEST_SHARE = 0.45 # …i najkrótsza (żeby nie powstał odwrotny wzorzec)

errors, warns = [], []
ids = set()
total = 0
questions = ok_longest = ok_shortest = 0
index = json.loads((ROOT / "index.json").read_text(encoding="utf-8"))
for th_id in index["threads"]:
    th = json.loads((ROOT / f"{th_id}.json").read_text(encoding="utf-8"))
    skills = {s["id"] for s in th["skills"]}
    if th.get("group") not in {g["id"] for g in index.get("groups", [])}:
        errors.append(f"{th_id}: brak lub nieznana grupa wątku (group)")
    if not th.get("goal"):
        warns.append(f"{th_id}: brak celu wątku (goal)")
    used_skills = set()
    by_id = {c["id"]: c for c in th["cards"]}
    for c in th["cards"]:
        total += 1
        cid = c["id"]
        where = f"{th_id}/{cid}"
        if cid in ids:
            errors.append(f"{where}: powtórzone id")
        ids.add(cid)
        if c.get("type") not in TYPES:
            errors.append(f"{where}: zły typ {c.get('type')}")
        if c.get("skill") not in skills:
            errors.append(f"{where}: nieznana umiejętność {c.get('skill')}")
        used_skills.add(c.get("skill"))
        if c.get("level") not in (1, 2, 3):
            errors.append(f"{where}: level musi być 1–3")
        if "twinOf" in c:
            base = by_id.get(c["twinOf"])
            if not base or base.get("type") in ("intro", "bridge") or "twinOf" in base:
                errors.append(f"{where}: twinOf musi wskazywać kartę-pytanie z tego wątku (nie bliźniaka)")
            elif base.get("skill") != c.get("skill"):
                errors.append(f"{where}: bliźniak musi mieć tę samą umiejętność co {c['twinOf']}")
        if "bridge" in c and by_id.get(c["bridge"], {}).get("type") != "bridge":
            errors.append(f"{where}: bridge wskazuje na {c['bridge']}, który nie jest kartą-pomostem")
        if c["type"] in ("intro", "bridge"):
            if len(c.get("t", "")) > LIMITS["t"]:
                errors.append(f"{where}: tekst {len(c['t'])} > {LIMITS['t']} znaków")
            continue
        q, opts, a = c.get("q", ""), c.get("opts", []), c.get("a", "")
        if len(q) > LIMITS["q"]:
            errors.append(f"{where}: pytanie {len(q)} > {LIMITS['q']}")
        if len(a) > LIMITS["a"]:
            errors.append(f"{where}: wyjaśnienie {len(a)} > {LIMITS['a']}")
        oks = [o for o in opts if o.get("ok")]
        if len(oks) != 1:
            errors.append(f"{where}: musi być dokładnie 1 dobra odpowiedź (jest {len(oks)})")
        if c["type"] == "vs" and len(opts) != 2:
            errors.append(f"{where}: karta A/B musi mieć 2 opcje")
        if not 2 <= len(opts) <= 4:
            errors.append(f"{where}: 2–4 opcje")
        for o in opts:
            if len(o["t"]) > LIMITS["opt"]:
                errors.append(f"{where}: opcja {len(o['t'])} > {LIMITS['opt']}: {o['t'][:40]}…")
            if not o.get("ok") and not o.get("why"):
                errors.append(f"{where}: zła odpowiedź bez „dlaczego kusi”: {o['t'][:40]}…")
            if o.get("why") and len(o["why"]) > LIMITS["why"]:
                errors.append(f"{where}: why {len(o['why'])} > {LIMITS['why']}")
        good = len(oks[0]["t"]) if oks else 0
        bad_lens = [len(o["t"]) for o in opts if not o.get("ok")]
        # odpowiedzi typu „20” / „9” (liczby, kody): długość nic nie zdradza, pomijamy regułę
        if oks and bad_lens and max(bad_lens + [good]) > 8:
            questions += 1
            if good > max(bad_lens):
                ok_longest += 1
            if good < min(bad_lens):
                ok_shortest += 1
            if good > max(bad_lens) * OK_MAX_RATIO:
                errors.append(f"{where}: poprawna odpowiedź ({good} zn.) wyraźnie dłuższa od złych (max {max(bad_lens)}) – zdradza się długością")
            if good < min(bad_lens) * OK_MIN_RATIO:
                errors.append(f"{where}: poprawna odpowiedź ({good} zn.) wyraźnie krótsza od złych (min {min(bad_lens)}) – zdradza się długością")
        worst = max([len(o["t"]) + len(o.get("why", "")) for o in opts if not o.get("ok")] or [0])
        after = len(q) + good + worst + len(a)
        if after > WORST_AFTER_ANSWER:
            errors.append(f"{where}: po złej odpowiedzi {after} > {WORST_AFTER_ANSWER} znaków na ekranie")
    for s in skills - used_skills:
        warns.append(f"{th_id}: umiejętność {s} nie ma kart")

print(f"Kart: {total}")
if questions:
    share = ok_longest / questions
    print(f"Poprawna jest najdłuższa w {ok_longest}/{questions} pytań ({share:.0%}, limit {OK_LONGEST_SHARE:.0%})")
    if share > OK_LONGEST_SHARE:
        errors.append(f"poprawna odpowiedź za często najdłuższa: {share:.0%}")
    short = ok_shortest / questions
    print(f"Poprawna jest najkrótsza w {ok_shortest}/{questions} pytań ({short:.0%}, limit {OK_SHORTEST_SHARE:.0%})")
    if short > OK_SHORTEST_SHARE:
        errors.append(f"poprawna odpowiedź za często najkrótsza: {short:.0%}")
for w in warns:
    print("UWAGA:", w)
for e in errors:
    print("BŁĄD:", e)
sys.exit(1 if errors else 0)
