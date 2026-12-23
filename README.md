# Dynasty HQ: Sleeper league dashboard

A dashboard for a Sleeper dynasty league, built with plain HTML, CSS and JS. There's nothing to install or build. Your browser loads everything live from Sleeper's public API (no login or API key needed).

## Run it

Double-click `index.html` to open it in Chrome. Or, to serve it locally:

```bash
cd ~/Dev/sleeper-dashboard
python3 -m http.server 5173
# then open http://localhost:5173
```

On first load, enter your Sleeper username and pick the league, or paste a league ID. The page remembers that league. To link straight to it, use `index.html?league=<LEAGUE_ID>`.

## Tabs

- **Overview**: This week's matchups (they refresh every minute during the season, and playoff weeks pair teams from the bracket), standings with the playoff line, Max PF and lineup IQ, the week's top scorers, the latest moves, and a weekly scoring heatmap.
- **Power Rankings**: A blended score made of 35% all-play record, 25% actual record, 25% points for and 15% scoring over the last 3 weeks. It also shows a luck score: real wins minus the wins your all-play record predicts.
- **Teams**: A card for each team. Click one to see its full roster split into starters, bench, taxi and IR, along with ages, years in the league and the draft picks it owns.
- **Trades & Moves**: Every completed trade, waiver claim and free-agent pickup. Trades show what each side received, including players, picks and FAAB.
- **Draft Capital**: Rookie picks each team owns for the next 3 drafts, including picks it got in trades.
- **History**: Champions, runners-up, best record and points leader for every past season, plus a trophy case. Past seasons are found by following the league's renewal chain.

## Files

- `index.html`: page shell
- `app.js`: all logic, organized by tab
- `styles.css`: theme

The player database (around 5 MB) is cached in the browser's IndexedDB and refreshed at most once a day, as Sleeper asks.

## Dynasty trade values

`values.js` holds dynasty trade values from [DynastyProcess](https://github.com/dynastyprocess/data) (open data, GPL-3.0), mapped to Sleeper player IDs. They power the value grade on each trade, the Dynasty value card on the Teams tab and the team outlook labels (Contender, Middle, Rebuilding). DynastyProcess updates weekly; to refresh:

```bash
cd ~/Dev/sleeper-dashboard
python3 update_values.py
```

## Hosting (GitHub Pages)

The site is plain static files, so GitHub Pages serves it as is: push this folder to a public repository and turn on Pages (Settings → Pages → Deploy from a branch → `main`, `/ (root)`).

`.github/workflows/daily-data.yml` runs every morning and commits two things:

- `data/taxi_history.json`: every team's taxi squad and IR for the current week (`scripts/snapshot_taxi.py`). Sleeper doesn't keep past rosters, so this builds the history behind the Taxi call-ups table and the exact Bench/Taxi weeks on player cards.
- `values.js`: fresh DynastyProcess trade values (`update_values.py`).

You can also run it by hand from the repository's Actions tab ("Daily data refresh" → Run workflow).

## Next: taxi squad tracker

Planned approach: Sleeper's weekly matchup data lists the players on each team's active roster, and taxi players aren't in that list. So for any player who has ever been on a team's taxi squad, the tracker can count the weeks he was on the active roster. It then compares that count to the regular-season length (for example, eligible to go back to taxi if he was up for less than 25% of the season). This works back to week 1 with no manual logging.
