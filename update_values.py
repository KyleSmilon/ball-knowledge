#!/usr/bin/env python3
"""Refresh dynasty trade values for the dashboard.

Downloads DynastyProcess's open values (https://github.com/dynastyprocess/data, GPL-3.0),
maps them to Sleeper player IDs, and writes values.js next to this script.

    cd ~/Dev/sleeper-dashboard && python3 update_values.py

DynastyProcess updates its values about once a week.
Pass a folder holding values.csv and db_playerids.csv to build from local copies instead.
"""
import csv, io, json, os, sys, urllib.request

BASE = "https://raw.githubusercontent.com/DynastyProcess/data/master/files/"
HERE = os.path.dirname(os.path.abspath(__file__))


def read(name, local_dir=None):
    if local_dir:
        with open(os.path.join(local_dir, name), encoding="utf-8") as f:
            return f.read()
    with urllib.request.urlopen(BASE + name, timeout=60) as r:
        return r.read().decode("utf-8")


def build(local_dir=None):
    values = list(csv.DictReader(io.StringIO(read("values.csv", local_dir))))
    ids = csv.DictReader(io.StringIO(read("db_playerids.csv", local_dir)))
    fp_to_sleeper = {}
    for row in ids:
        fp, sl = (row.get("fantasypros_id") or "").strip(), (row.get("sleeper_id") or "").strip()
        if fp and sl and fp != "NA" and sl != "NA":
            fp_to_sleeper[fp] = sl

    def num(v):
        try:
            return int(float(v))
        except (TypeError, ValueError):
            return 0

    players, picks, date = {}, {}, ""
    for v in values:
        date = date or v.get("scrape_date", "")
        sf = num(v.get("value_2qb"))   # superflex value
        one = num(v.get("value_1qb"))  # 1QB value
        if v.get("pos") == "PICK":
            picks[v["player"]] = [sf, one]
        else:
            sl = fp_to_sleeper.get((v.get("fp_id") or "").strip())
            if sl:
                players[sl] = [sf, one]
    out = {"date": date, "source": "DynastyProcess", "p": players, "k": picks}
    with open(os.path.join(HERE, "values.js"), "w", encoding="utf-8") as f:
        f.write("// Dynasty trade values from DynastyProcess (github.com/dynastyprocess/data, GPL-3.0).\n")
        f.write("// Made by update_values.py. Each entry: [superflex value, 1QB value].\n")
        f.write("window.DP_VALUES = " + json.dumps(out, separators=(",", ":")) + ";\n")
    print(f"values.js written: {len(players)} players, {len(picks)} picks, values from {date}")


if __name__ == "__main__":
    build(sys.argv[1] if len(sys.argv) > 1 else None)
