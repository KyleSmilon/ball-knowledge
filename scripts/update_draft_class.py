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
        players.append({
            "id": a.get("id"), "cfb_id": cfb_id, "name": a.get("displayName") or a.get("fullName"),
            "pos": pos, "pos_rank": attrs.get("rank"), "overall": attrs.get("overall"),
            "height": a.get("displayHeight"), "weight": a.get("weight"),
            "college": college["name"], "college_abbr": college["abbr"], "logo": college["logo"],
            "link": link, "stat_season": stat_season, "stats": stats,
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
