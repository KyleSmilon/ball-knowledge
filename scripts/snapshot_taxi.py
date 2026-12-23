#!/usr/bin/env python3
"""Save every team's taxi squad (and IR) for the current NFL week.

Sleeper only shows current rosters, so this builds the history the taxi tracker
and player cards need. Run by the scheduled GitHub workflow; safe to run any time,
it overwrites the current week with the latest rosters.

    python3 scripts/snapshot_taxi.py <league_id>
"""
import json, os, sys, urllib.request

API = "https://api.sleeper.app/v1"
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "taxi_history.json")


def get(path):
    with urllib.request.urlopen(API + path, timeout=30) as r:
        return json.load(r)


def main(league_id):
    state = get("/state/nfl")
    league = get(f"/league/{league_id}")
    if not league:
        sys.exit(f"No league {league_id}")
    season, week = str(league["season"]), int(state.get("week") or 0)
    rosters = get(f"/league/{league_id}/rosters") or []

    hist = {"league_id": league_id, "weeks": {}}
    if os.path.exists(OUT):
        with open(OUT, encoding="utf-8") as f:
            hist = json.load(f)
    key = f"{season}-{week}"
    hist["weeks"][key] = {
        str(r["roster_id"]): {"taxi": r.get("taxi") or [], "ir": r.get("reserve") or []}
        for r in rosters
    }
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(hist, f, separators=(",", ":"), sort_keys=True)
    print(f"Saved taxi squads for {key}: {sum(len(v['taxi']) for v in hist['weeks'][key].values())} players")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "1312095943151091712")
