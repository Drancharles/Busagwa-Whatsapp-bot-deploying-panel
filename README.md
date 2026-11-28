# Bot Panel

Admin-run hosting panel for WhatsApp bots. Users sign up, get coins from you, pick a plan, paste a session ID, and deploy.

Contact numbers shown to users live in the `CONTACTS` array at the top of the script in `public/index.html`.

## Your bot repo
Set `BOT_REPO` to your WhatsApp bot's Git repo. The panel clones it, runs `npm install`, then starts `BOT_ENTRY` (default `index.js`) with the user's session ID in the `SESSION_ID` environment variable. Make sure your bot reads `process.env.SESSION_ID`.

## Run on Render
1. Push this folder to GitHub, then create a **Web Service** (use a paid instance; free instances sleep and stop the bots).
2. Build command: `npm install` — Start command: `npm start`
3. Add a **Persistent Disk** mounted at `/data`, and set `DATA_DIR=/data`. Without it, users, coins and bots are wiped on every redeploy.
4. Set the variables from `.env.example`. `ADMIN_USER`/`ADMIN_PASS` create your admin account on first start.

## Notes
- Admin has unlimited coins: deploys and renewals are free and never expire. Admin login is set at the top of `server.js` (ADMIN_USER / ADMIN_PASS). Default: admin / Admin@2026!Panel. Change it before deploying and keep your GitHub repo private. Env vars of the same names override it. The admin dashboard shows at the top after login.
- Database: SQLite file at DATA_DIR/panel.db. Download a backup any time from the admin dashboard.
- RAM is limited per plan (Node heap limit). CPU and disk are stored per plan but not hard-enforced; one Render service can't enforce them without Docker.
- Session IDs are AES-encrypted in the database.
- Add rate limiting (`express-rate-limit`) before going public.
