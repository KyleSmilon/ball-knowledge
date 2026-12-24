#!/usr/bin/env python3
"""Save the upcoming NFL draft's offensive prospects (QB/RB/WR/TE) to data/draft_class.json.

Source: ESPN's public draft board (rank, position rank, school, size) and college stats.
The class rolls over on its own: until May it's next spring's draft, from May on the one after.
Run daily by .github/workflows/daily-data.yml. Standard library only.
"""
import datetime as dt
import json
import os
import sys
import time
import urllib.request

CORE = "https://sports.core.api.espn.com/v2/sports/football"
OFFENSE = {"QB", "RB", "WR", "TE"}
OUT = os.path.join(os.path.dirname(__file__), "..", "data", "draft_class.json")


def get(url, tries=3):
    url = url.replace("http://", "https://")
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "ball-knowledge-dashboard"})
            with urllib.request.urlopen(req, timeout=20) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            time.sleep(1 + i)
        except Exception:
            time.sleep(1 + i)
    return None


def class_year(today):
    # the NFL draft is in late April; after it, the next class is the one to watch
    return today.year + (1 if today.month >= 5 else 0)


STAT_KEYS = {
    "passing": ["completions", "passingAttempts", "passingYards", "passingTouchdowns", "interceptions"],
    "rushing": ["rushingAttempts", "rushingYards", "rushingTouchdowns"],
    "receiving": ["receptions", "receivingYards", "receivingTouchdowns"],
}


def college_stats(cfb_id, year):
    # the last college season played: the fall before the draft, or the one before that early on
    for season in (year - 1, year - 2):
        d = get(f"{CORE}/leagues/college-football/seasons/{season}/types/2/athletes/{cfb_id}/statistics")
        if not d:
            continue
        out = {}
        for cat in (d.get("splits") or {}).get("categories", []):
            keys = STAT_KEYS.get(cat.get("name"))
            if not keys:
                continue
            vals = {s["name"]: s.get("value") for s in cat.get("stats", []) if s.get("name") in keys}
            if any(vals.values()):
                out[cat["name"]] = {k: vals.get(k) or 0 for k in keys}
        if out:
            return season, out
    return None, {}


def nfl_order(year):
    """Projected NFL draft order from the live standings of the season before the draft.

    Teams outside playoff position pick first, worst record first; teams in playoff position
    follow, also worst record first. Point differential breaks ties (the NFL uses strength of
    schedule, which ESPN doesn't publish here). Traded NFL picks aren't known until the order is set.
    """
    d = get(f"https://site.web.api.espn.com/apis/v2/sports/football/nfl/standings?season={year - 1}")
    teams = []
    for conf in (d or {}).get("children", []):
        for e in conf.get("standings", {}).get("entries", []):
            st = {x.get("name"): x for x in e.get("stats", [])}
            val = lambda k: (st.get(k) or {}).get("value") or 0
            t = e.get("team", {})
            teams.append({
                "abbr": t.get("abbreviation"), "name": t.get("displayName"), "short": t.get("shortDisplayName"),
                "logo": ((t.get("logos") or [{}])[0]).get("href", ""),
                "record": (st.get("overall") or {}).get("displayValue") or f"{int(val('wins'))}-{int(val('losses'))}",
                "pct": val("winPercent"), "diff": val("pointDifferential"),
                "in": 0 < val("playoffSeed") <= 7,
            })
    teams.sort(key=lambda t: (t["in"], t["pct"], t["diff"]))
    for i, t in enumerate(teams):
        t["pick"] = i + 1
        del t["pct"], t["diff"]
    return teams


# ---------- NFL team needs (offense), from Sleeper rosters + DynastyProcess values ----------
SLEEPER_TO_ESPN = {"WAS": "WSH"}
SLOTS = {"QB": 1, "RB": 1, "WR": 3, "TE": 1}
OLD = {"QB": 34, "RB": 28, "WR": 30, "TE": 31}       # age when a starter starts to look like a need
REACH = {"QB": 14, "RB": 5, "WR": 8, "TE": 5}          # how far a team will move a position up or down its board
DEFENSE_REACH = 2.5                                   # defense needs aren't modeled: an average nudge


def load_values():
    path = os.path.join(os.path.dirname(__file__), "..", "values.js")
    try:
        txt = open(path).read()
        return json.loads(txt[txt.index("{"):txt.rindex("}") + 1]).get("p", {})
    except Exception:
        return {}


# how much a recent draft pick at a position takes away from a team's need there
PICK_WEIGHT = {1: 0.7, 2: 0.6, 3: 0.5}        # rounds 4-7: 0.35
DEPTH_ROOKIE_WEIGHT = 0.3                     # a rookie on the depth chart we have no draft data for


def draft_history():
    """sleeper_id -> (draft_year, draft_round) from DynastyProcess's open player IDs."""
    import csv, io
    url = "https://raw.githubusercontent.com/DynastyProcess/data/master/files/db_playerids.csv"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "ball-knowledge-dashboard"})
        with urllib.request.urlopen(req, timeout=30) as r:
            rows = csv.DictReader(io.StringIO(r.read().decode("utf-8", "replace")))
            out = {}
            for x in rows:
                sid, yr, rd = x.get("sleeper_id"), x.get("draft_year"), x.get("draft_round")
                if sid and sid != "NA" and yr and yr != "NA" and rd and rd != "NA":
                    out[sid] = (int(float(yr)), int(float(rd)))
            return out
    except Exception:
        return {}


def team_needs(year):
    """0 (set) to 1 (desperate) for QB/RB/WR/TE on every NFL team."""
    players = get("https://api.sleeper.app/v1/players/nfl") or {}
    vals = load_values()
    drafted = draft_history()
    rooms = {}
    for pid, p in players.items():
        team, pos = p.get("team"), p.get("position")
        # injured players count (Sleeper marks IR as status "Inactive"); practice squads don't
        if not team or pos not in SLOTS or p.get("status") == "Practice Squad":
            continue
        v = (vals.get(pid) or [0, 0])[1]   # 1QB value: the NFL doesn't play superflex
        # recent draft investment: picks from the last two drafts, higher picks count more
        yr_rd = drafted.get(pid)
        invest = 0
        if yr_rd and yr_rd[0] >= year - 2:
            invest = PICK_WEIGHT.get(yr_rd[1], 0.35) * (1 if yr_rd[0] == year - 1 else 0.6)
        elif not yr_rd and (p.get("years_exp") or 0) == 0 and p.get("depth_chart_order"):
            invest = DEPTH_ROOKIE_WEIGHT
        rooms.setdefault(SLEEPER_TO_ESPN.get(team, team), {}).setdefault(pos, []).append(
            {"v": v, "age": p.get("age") or 26, "name": p.get("full_name"), "invest": invest,
             "pick": f"{yr_rd[0]} Rd {yr_rd[1]}" if invest and yr_rd else ("rookie" if invest else None)})
    # a team's starters at each spot, ranked against every other team's
    starters = {}
    for team, room in rooms.items():
        for pos, n in SLOTS.items():
            best = sorted(room.get(pos, []), key=lambda x: -x["v"])[:n]
            best += [{"v": 0, "age": 26, "name": None}] * (n - len(best))
            starters[(team, pos)] = best
    needs = {}
    for pos, n in SLOTS.items():
        for slot in range(n):
            league = sorted(starters[(t, pos)][slot]["v"] for t in rooms)
            for team in rooms:
                st = starters[(team, pos)][slot]
                below = sum(1 for v in league if v < st["v"]) / max(1, len(league) - 1)
                quality = 1 - below                                       # weakest starter in the NFL -> 1
                age = min(1, max(0, (st["age"] - OLD[pos] + 1) / 4)) if st["name"] else 1
                needs.setdefault(team, {}).setdefault(pos, []).append(0.75 * quality + 0.25 * age)
    out = {}
    for team, d in needs.items():
        out[team] = {}
        for pos, v in d.items():
            # for WR the weakest of the top three matters most; elsewhere it's the one starter
            base = max(v) if pos == "WR" else v[0]
            factor = 1.0
            for x in rooms[team].get(pos, []):
                factor *= 1 - x["invest"]
            out[team][pos] = round(base * max(0.2, factor), 3)
        out[team]["_starters"] = {pos: [x["name"] for x in starters[(team, pos)] if x["name"]] for pos in SLOTS}
        out[team]["_recent"] = {pos: [f'{x["name"]} ({x["pick"]})' for x in rooms[team].get(pos, []) if x["invest"]] for pos in SLOTS}
    return out


def mock_draft(order, board, needs, rounds=3):
    """Pick by pick: best player available, nudged toward a team's offensive needs."""
    avail = sorted([b for b in board if b.get("overall")], key=lambda b: b["overall"])
    need = {t["abbr"]: {k: v for k, v in (needs.get(t["abbr"]) or {}).items() if not k.startswith("_")} for t in order}
    picks, n = {}, len(order)
    for rd in range(rounds):
        for i, t in enumerate(order):
            if not avail:
                return picks
            top = avail[0]["overall"]
            window = [b for b in avail if b["overall"] <= top + 16]
            nd = need.get(t["abbr"], {})
            def score(b):
                # a big need moves a position up the board; a position the team is set at moves down
                bonus = REACH[b["pos"]] * (1.6 * nd.get(b["pos"], 0.5) - 0.5) if b["pos"] in REACH else DEFENSE_REACH
                return b["overall"] - bonus
            pick = min(window, key=score)
            avail.remove(pick)
            before = nd.get(pick["pos"]) if pick["pos"] in nd else None
            if pick["pos"] in nd:
                nd[pick["pos"]] *= 0.25 if pick["pos"] != "WR" else 0.6   # filled (WR rooms take two)
            picks[pick["id"]] = {"round": rd + 1, "pick": i + 1, "overall_pick": rd * n + i + 1, "team": t["abbr"],
                                 "team_name": t["name"], "logo": t["logo"], "need": round(before, 2) if before is not None else None,
                                 "reach": pick["overall"] - (rd * n + i + 1)}
    return picks


# ---------- college career: every season's class year, stats and team totals ----------
CFB = f"{CORE}/leagues/college-football"
CLASS_NUM = {"FR": 1, "SO": 2, "JR": 3, "SR": 4, "GR": 5}
_team_cache = {}


def team_receiving(season, team_id):
    k = (season, team_id)
    if k not in _team_cache:
        d = get(f"{CFB}/seasons/{season}/types/2/teams/{team_id}/statistics") or {}
        rec = next((c for c in (d.get("splits") or {}).get("categories", []) if c.get("name") == "receiving"), {})
        vals = {x["name"]: x.get("value") or 0 for x in rec.get("stats", [])}
        _team_cache[k] = {"yds": vals.get("receivingYards", 0), "td": vals.get("receivingTouchdowns", 0)}
    return _team_cache[k]


def career(cfb_id, year):
    """Oldest season first: class year, team receiving totals and the player's stats."""
    out = []
    for season in range(year - 6, year):
        info = get(f"{CFB}/seasons/{season}/athletes/{cfb_id}")
        if not info:
            continue
        stats = {}
        d = get(f"{CFB}/seasons/{season}/types/2/athletes/{cfb_id}/statistics")
        for cat in ((d or {}).get("splits") or {}).get("categories", []):
            if cat.get("name") in ("passing", "rushing", "receiving", "general"):
                stats[cat["name"]] = {x["name"]: x.get("value") or 0 for x in cat.get("stats", [])}
        if not stats:
            continue
        tref = (info.get("team") or {}).get("$ref", "")
        tid = tref.split("/teams/")[-1].split("?")[0] if "/teams/" in tref else None
        cls = ((info.get("experience") or {}).get("abbreviation") or "").upper()
        out.append({"season": season, "cls": CLASS_NUM.get(cls), "team": tid,
                    "team_recv": team_receiving(season, tid) if tid else None, "stats": stats})
    # ESPN reports today's class on every season, so count back from the latest one
    if out and out[-1]["cls"]:
        now, last = out[-1]["cls"], out[-1]["season"]
        for c in out:
            c["cls"] = max(1, now - (last - c["season"]))
    return out


# ---------- hit chance ----------
# A "hit": a top-24 season (RB, WR) or top-12 season (QB, TE) within his first three NFL seasons.
# Start from how often players at his position taken around his projected pick have hit, then shift
# the odds for the college signals research ties to NFL success. Every step is saved so the site can
# show its work. These are estimates built from published hit-rate studies, not a fitted model.
import math
BASE = {   # (projected pick, hit rate) anchors; between anchors the rate is interpolated
    "WR": [(1, .62), (10, .55), (20, .45), (32, .36), (64, .2), (100, .09), (160, .04), (260, .02)],
    "RB": [(1, .82), (15, .75), (32, .62), (64, .42), (100, .24), (160, .09), (260, .04)],
    "QB": [(1, .52), (10, .42), (32, .25), (64, .1), (100, .05), (260, .02)],
    "TE": [(1, .58), (20, .5), (32, .42), (64, .28), (100, .14), (160, .05), (260, .02)],
}


def base_rate(pos, pick):
    pts = BASE[pos]
    pick = max(1, min(pick, pts[-1][0]))
    for (x1, y1), (x2, y2) in zip(pts, pts[1:]):
        if x1 <= pick <= x2:
            f = (math.log(pick) - math.log(x1)) / (math.log(x2) - math.log(x1))
            return y1 + (y2 - y1) * f
    return pts[-1][1]


def clamp(x, lo, hi):
    return max(lo, min(hi, x))


def hit_chance(pos, pick, car):
    base = base_rate(pos, pick)
    steps = []
    def add(label, shift):
        if abs(shift) >= 0.02:
            steps.append({"label": label, "shift": round(shift, 2)})
    seasons = [c for c in car if c["stats"]]
    last = seasons[-1] if seasons else None
    gp = lambda c: (c["stats"].get("general") or {}).get("gamesPlayed") or 12
    if last and last.get("cls"):
        if last["cls"] <= 3:
            add("Leaves school early (produced young)", 0.25)
        elif last["cls"] >= 5:
            add("Sixth-year / graduate player (older prospect)", -0.3)
    if pos in ("WR", "TE") and seasons:
        thresh = 0.2 if pos == "WR" else 0.15
        def dom(c):
            r, t = c["stats"].get("receiving") or {}, c.get("team_recv") or {}
            if not t or not t.get("yds"):
                return None
            ys = (r.get("receivingYards") or 0) / t["yds"]
            ts = (r.get("receivingTouchdowns") or 0) / t["td"] if t.get("td") else ys
            return (ys + ts) / 2
        doms = [(c, dom(c)) for c in seasons]
        brk = next((c for c, d in doms if d is not None and d >= thresh), None)
        if brk and brk.get("cls"):
            shift = {1: 0.65, 2: 0.3, 3: -0.25, 4: -0.6}.get(brk["cls"], -0.8)
            add(f"Broke out as a {['', 'freshman', 'sophomore', 'junior', 'senior', 'grad'][min(brk['cls'], 5)]} ({round(dom(brk) * 100)}% of team production)", shift)
        elif any(d is not None for _, d in doms):
            add(f"Never had {int(thresh * 100)}% of his team's receiving production", -0.9)
        dl = doms[-1][1]
        if dl is not None:
            add(f"Final season: {round(dl * 100)}% of team receiving yards and TDs", clamp((dl - (0.27 if pos == 'WR' else 0.17)) * 3, -0.6, 0.6))
    if pos == "RB" and last:
        ru, rc = last["stats"].get("rushing") or {}, last["stats"].get("receiving") or {}
        g = gp(last)
        scrim = ((ru.get("rushingYards") or 0) + (rc.get("receivingYards") or 0)) / g
        add(f"{round(scrim)} scrimmage yards per game", clamp((scrim - 100) / 100, -0.6, 0.6))
        rpg = (rc.get("receptions") or 0) / g
        add(f"{rpg:.1f} catches per game (passing-down role)", clamp((rpg - 1.5) * 0.25, -0.35, 0.4))
        att = ru.get("rushingAttempts") or 0
        if att >= 50:
            ypc = (ru.get("rushingYards") or 0) / att
            add(f"{ypc:.1f} yards per carry", clamp((ypc - 5.5) * 0.2, -0.3, 0.3))
    if pos == "QB" and last:
        pa, ru = last["stats"].get("passing") or {}, last["stats"].get("rushing") or {}
        g = gp(last)
        att = pa.get("passingAttempts") or 0
        if att >= 100:
            cmp = (pa.get("completions") or 0) / att
            add(f"{cmp * 100:.0f}% completions", clamp((cmp - 0.64) * 4, -0.5, 0.5))
            ypa = (pa.get("passingYards") or 0) / att
            add(f"{ypa:.1f} yards per attempt", clamp((ypa - 8) * 0.25, -0.4, 0.4))
        rpg = (ru.get("rushingYards") or 0) / g
        add(f"{round(rpg)} rushing yards per game", clamp((rpg - 20) / 40 * 0.6, -0.4, 0.7))
        starts = sum(1 for c in seasons if ((c["stats"].get("passing") or {}).get("passingAttempts") or 0) >= 150)
        if starts >= 3:
            add(f"{starts} seasons as a starter", 0.1)
        elif starts <= 1:
            add("One season or less as a starter", -0.2)
    logit = math.log(base / (1 - base)) + sum(x["shift"] for x in steps)
    p = clamp(1 / (1 + math.exp(-logit)), 0.01, 0.95)
    return {"p": round(p, 3), "base": round(base, 3), "pick": pick, "steps": steps}


def main():
    year = int(sys.argv[1]) if len(sys.argv) > 1 else class_year(dt.date.today())
    board = get(f"{CORE}/leagues/nfl/seasons/{year}/draft/athletes?limit=1000")
    if not board or not board.get("items"):
        print(f"No {year} draft board on ESPN yet; keeping the old file.")
        return
    colleges, players, board_all = {}, [], []
    for item in board["items"]:
        a = get(item["$ref"])
        if not a:
            continue
        pos = (a.get("position") or {}).get("abbreviation")
        attrs = {x.get("name"): x.get("value") for x in a.get("attributes", [])}
        board_all.append({"id": a.get("id"), "pos": pos, "overall": attrs.get("overall")})
        if pos not in OFFENSE:
            continue
        cref = (a.get("college") or {}).get("$ref")
        if cref and cref not in colleges:
            c = get(cref) or {}
            colleges[cref] = {"name": c.get("shortName") or c.get("name") or "", "abbr": c.get("abbrev") or "",
                              "logo": ((c.get("logos") or [{}])[0]).get("href", "")}
        college = colleges.get(cref, {"name": "", "abbr": "", "logo": ""})
        cfb_ref = (a.get("athlete") or {}).get("$ref", "")
        cfb_id = cfb_ref.rstrip("/").split("/athletes/")[-1].split("?")[0] if "/athletes/" in cfb_ref else None
        link = next((l["href"] for l in a.get("links", []) if "playercard" in l.get("rel", []) and "desktop" in l.get("rel", [])), "")
        stat_season, stats = college_stats(cfb_id, year) if cfb_id else (None, {})
        car = career(cfb_id, year) if cfb_id else []
        players.append({
            "id": a.get("id"), "cfb_id": cfb_id, "name": a.get("displayName") or a.get("fullName"),
            "pos": pos, "pos_rank": attrs.get("rank"), "overall": attrs.get("overall"),
            "height": a.get("displayHeight"), "weight": a.get("weight"),
            "college": college["name"], "college_abbr": college["abbr"], "logo": college["logo"],
            "link": link, "stat_season": stat_season, "stats": stats,
            "_career": car,
        })
        time.sleep(0.05)
    players.sort(key=lambda p: (p["overall"] or 9999, p["pos_rank"] or 99))
    # mock the NFL draft: projected order, best available nudged toward each team's needs
    order = nfl_order(year)
    needs = team_needs(year) if order else {}
    picks = mock_draft(order, board_all, needs) if order else {}
    for p in players:
        if p["id"] in picks:
            p["proj"] = picks[p["id"]]
        # hit chance from the projected pick (or his board rank, if the mock didn't reach him)
        pick = (p.get("proj") or {}).get("overall_pick") or int(p["overall"] or 150) + 10
        p["hit"] = hit_chance(p["pos"], pick, p.pop("_career"))
    data = {
        "year": year,
        "updated": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%MZ"),
        "source": "ESPN draft board",
        "board_size": len(board["items"]),
        "nfl_order": order,
        "needs": {t: {k: v for k, v in d.items()} for t, d in needs.items()},
        "players": players,
    }
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    old = None
    if os.path.exists(OUT):
        with open(OUT) as f:
            try:
                old = json.load(f)
            except Exception:
                old = None
    if old and old.get("players") == players and old.get("year") == year:
        print("Draft class unchanged.")
        return
    with open(OUT, "w") as f:
        json.dump(data, f, indent=1)
    print(f"Saved {len(players)} offensive prospects for the {year} draft.")


if __name__ == "__main__":
    main()
