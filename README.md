# New York G League

Astro (SSR, Node adapter) site for the league: a public history site (champions, standings, playoff picture, managers, record book) plus the members-only Awards Tracker, all built from Yahoo Fantasy Football data. Styled per [DESIGN.md](./DESIGN.md).

## Pages

**Public** (no sign-in):

| Route | What |
| --- | --- |
| `/` | Home: current race, reigning champion, champions by year, title leaders |
| `/playoffs` | Playoff picture (NFL.com-style): seeds, clinch marks (`*` `y` `x` `e`), in the hunt, playoff/bye/title odds, bracket preview; during and after the playoffs, the live bracket |
| `/seasons`, `/seasons/<year>` | Every season: podium, final standings, playoff bracket, weekly results |
| `/managers`, `/managers/<id>` | Career records, titles, playoff history, head-to-head (matched across seasons by Yahoo account) |
| `/records` | Record book: biggest weeks, blowouts, closest games, best/worst seasons, streaks |

**Members** (Yahoo sign-in, league managers only):

| Route | What |
| --- | --- |
| `/awards` | Awards Ceremony: winners by category (formula, vote, or commissioner override) |
| `/stats` | Stat Trackers & Yahoo Sync: luck map, coaching IQ, formula leaders, bonehead log, sync history |
| `/commish` | Commissioner desk: sync, history import, ballot, voter links, overrides, custom awards, thresholds, sacko ledger, audit log |
| `/vote/<token>` | Signed-in manager ballot link (can't vote for yourself) |

Only Yahoo accounts managing a team in the league are admitted; commissioner tools come from Yahoo's league manager role. Demo data (`npm run seed`) is never shown to signed-out visitors. `/hall-of-fame` redirects to `/seasons`.

## Setup

Requires Node ≥ 22.22 (`nvm use`).

```sh
npm install
cp .env.example .env     # fill in values
npm run seed             # optional demo league (3 seasons); `npm run seed -- --reset` to wipe
npm test
npm run dev
```

Data lives in SQLite at `data/league.db` (override with `DATABASE_PATH`).

## Connecting Yahoo

1. Apply for Yahoo Fantasy Sports API access at <https://sports.yahoo.com/developer/access/> and wait for approval.
2. Create an app at <https://developer.yahoo.com/apps/> with **Fantasy Sports: Read** access and OpenID Connect enabled.
3. Register `https://nygleague.com/auth/yahoo/callback` as the callback URI (Yahoo requires HTTPS).
4. Set `YAHOO_CLIENT_ID`, `YAHOO_CLIENT_SECRET`, `YAHOO_REDIRECT_URI` and `YAHOO_LEAGUE_KEY` in `.env` / production. The league key can be **any** season's key (e.g. `449.l.60813`): sync follows Yahoo's renewal chain to the newest season by itself.

**On a server** (production): sign in at `/login` with the commissioner account; that stores the sync connection.

**From your machine** (no server needed):

```sh
npm run yahoo:connect        # prints a Yahoo link; sign in, click Agree, paste the code Yahoo shows
npm run sync -- --history    # current season + every earlier season
```

This uses Yahoo's out-of-band (`oob`) flow, so it works whatever callback URI the Yahoo app has registered. Web sign-in at `/login` still needs `YAHOO_REDIRECT_URI` to exactly match a Redirect URI on the Yahoo app, otherwise Yahoo answers `invalid redirect uri`.

## Deploying to Cloudflare (nygleague.com)

Production runs on Cloudflare Workers. `src/worker.ts` forwards every request to one SQLite-backed **Durable Object** (`LeagueSite`) that runs the Astro app and holds the league database (same schema as `data/league.db`, with Cloudflare point-in-time recovery). A **Cron Trigger** syncs Yahoo daily at 10:00 UTC. Config lives in `cloudflare.config.ts`. Local development still uses Node (`npm run dev`, `data/league.db`); only `DEPLOY_TARGET=cloudflare` builds use the Cloudflare adapter.

Requirements: the domain on Cloudflare (it is), and the **Workers Paid plan** ($5/month). The playoff-picture math and the Yahoo sync need more CPU and outbound requests than the free plan allows.

First deploy:

```sh
npx cf auth login                 # opens a browser to sign in to Cloudflare
cp .secrets.example .secrets      # fill in YAHOO_CLIENT_ID, YAHOO_CLIENT_SECRET, CRON_SECRET
npm run deploy:secrets            # builds, uploads the Worker + secrets, attaches nygleague.com
```

Later deploys: `npm run deploy` (secrets are kept). `npm run preview:cf` runs the production build locally in the Workers runtime.

After deploying, the production database starts empty. Once Yahoo approves Fantasy API access, the commissioner signs in at https://nygleague.com/login (that stores the sync connection in production), then on `/commish` clicks **Sync now** and **Import league history** (3 seasons per click; repeat until none remain). `npm run sync` and `npm run yahoo:connect` only affect the local database.

## Local testing

`.env.example` enables `DEV_AUTH_BYPASS` for local Astro development. On `localhost`, the app uses a simulated commissioner account so you can test the pages without signing in. The bypass is compiled out of production builds and is only active on loopback hosts. To test a manager-specific ballot locally, set `DEV_AUTH_TEAM_KEY` to that team's Yahoo team key. Yahoo OAuth sign-in itself remains production-only.

Sync only imports weeks where every matchup is final (`postevent`); already-synced weeks are skipped unless forced.
If Yahoo returns `invalid_grant`, the expired commissioner connection is cleared; sign in again with the commissioner account. The first successful sync after loading demo data removes the demo seasons and their related records before importing the live league.
If Yahoo returns `403` with “This application is not authorized,” the developer app may not yet have Yahoo Fantasy API access approval. Verify the app’s **Fantasy Sports: Read** access, complete Yahoo’s API access application/review, then reconnect and sync again. OAuth can succeed even when the app is not permitted to read fantasy data.

## Weekly sync

Run after each week's games finish, e.g. Tuesday morning (and more often during the playoffs if you want live scores on the playoff picture):

```sh
# cron on the host
0 9 * * 2  cd /path/to/app && npm run sync
# or hit the running server
curl -X POST -H "Authorization: Bearer $CRON_SECRET" https://your-host/api/sync
```

`npm run sync -- --history` also imports earlier seasons (standings, scores, playoffs, transactions; skips ones already imported). `--full-history` also pulls weekly lineups for old seasons (many more Yahoo requests). The commissioner desk has an **Import league history** button that does the same.

## Playoff picture

Seeding follows Yahoo: win percentage, then points for (division leaders first in leagues with divisions). Clinch marks are exact, checked against every possible outcome of the remaining games (with ≤18 left; otherwise safe bounds), and treat a tie in wins as unresolved. Odds come from 5,000 simulated seasons using each team's scoring so far, blended with Yahoo projections. Results are cached until the next sync.

## Voting

On `/commish`: **Generate voter links**, send each manager their link, set a close time, and open the ballot. Voters must sign in with the Yahoo account managing the team assigned to the link. Winners resolve as: commissioner override → formula → top vote tally.

## Caveats

- Yahoo Fantasy API access is subject to Yahoo approval; OAuth alone does not grant API access. The Yahoo API mapping (`src/lib/sync.ts`) was written against Yahoo's documented response shapes and may need tweaks against your league's real responses.
- `node:sqlite` is experimental in Node 22 (a warning is expected).
- Yahoo OAuth callbacks and production session cookies use the canonical host `nygleague.com` over HTTPS.

## Styling

Tailwind CSS v4 via `@tailwindcss/vite`. Theme tokens (the Gotham Athletic Gala palette and fonts) live in the `@theme` block of `src/styles/global.css`.

`CRON_SECRET` is an application secret for the weekly sync endpoint. Yahoo client credentials are configured separately for development and production.
