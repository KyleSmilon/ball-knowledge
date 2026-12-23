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


def main():
    year = int(sys.argv[1]) if len(sys.argv) > 1 else class_year(dt.date.today())
    board = get(f"{CORE}/leagues/nfl/seasons/{year}/draft/athletes?limit=1000")
    if not board or not board.get("items"):
        print(f"No {year} draft board on ESPN yet; keeping the old file.")
        return
    colleges, players = {}, []
    for item in board["items"]:
        a = get(item["$ref"])
        if not a:
            continue
        pos = (a.get("position") or {}).get("abbreviation")
        if pos not in OFFENSE:
            continue
        attrs = {x.get("name"): x.get("value") for x in a.get("attributes", [])}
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
    data = {
        "year": year,
        "updated": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%MZ"),
        "source": "ESPN draft board",
        "board_size": len(board["items"]),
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
