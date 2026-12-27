# Live Refresh (required)

The **Refresh** button rebuilds **spend + staging + Finary** from Drive via Apps Script. It does **not** use the static encrypted vault for live updates.

## One-time setup

1. Open the Google Sheet → **Extensions → Apps Script**.
2. Paste the latest [`WalletExport.gs`](./WalletExport.gs) → Save.
3. **Deploy → New deployment → Web app** (or **Manage deployments → Edit → New version** after each `.gs` change)
   - Execute as: **Me**
   - Who has access: **Anyone**
4. Copy the `/exec` URL.
5. Unlock the dashboard → **⚙️ Settings** → paste into **Apps Script web app URL** → Save.

The `/exec` URL works like a password: anyone who has it gets the full unencrypted snapshot, without the vault passphrase. Keep it only in the dashboard's Settings, and never commit it. To replace it, create a **new deployment**, archive the old one, and paste the new URL in Settings.

The dashboard also refreshes by itself each time it is opened or unlocked, once the URL is set.

## What Refresh does (one click)

1. Calls the web app with `full=1&fresh=1` (JSONP, cache-busted).
2. Apps Script picks the **newest** Drive `wallet-database` (trashes older duplicates), rebuilds **Spend** transactions + budgets.
3. Extracts **Staging** (Savings → Bourso LDDS) from that same SQLite.
4. Merges the **newest** Drive `finary-balances.json` for **PEA / Livret / allocation**, then overlays staging so Finary cannot wipe LDDS.
5. Keeps `wallet-snapshot.json` private on Drive, and removes link sharing left by older versions of the script.
6. Returns the full snapshot → dashboard replaces live state (no stale localStorage leftover).

The labels at the top show the state of each source (see below).

## Finary freshness

The browser **cannot** log into Finary (no MCP / OAuth from GitHub Pages). **Refresh** only merges Drive’s `finary-balances.json`.

Workflow:
1. A scheduled Claude task copies Finary to Drive. To do it sooner, ask Claude or Cursor to **sync Finary** (pulls live PEA / Livret → overwrites Drive `finary-balances.json`, keeps PEE / contributions / history).
2. The dashboard loads the new file when you open it, when you come back to it after 15 minutes, or when you click **Refresh**.

## Source labels and Fix

Green = working, yellow = loaded but old or incomplete, red = did not load. Click a label to see what it means.

| Label | Yellow when | Red when |
|-------|-------------|----------|
| Google Drive | the Refresh is still running | no URL in Settings, or the last Refresh failed |
| Finary | balances over 36 hours old | no balances in the data |
| Banks to Finary | a bank last reached over 3 days ago | |
| Spending | Money Manager backup over 3 days old, or the PEA buffer in its Savings profile could not be read | no movements, or the backup is unreadable |
| Budgets | one the key figures need is missing | no budgets |
| History | last recorded day over 3 days ago | no recorded history |
| Gemini (only once a key was used) | | the last check-in failed |

**Fix** runs a Refresh, then lists what is left with the step and a link. It cannot sync Finary.

## Cursor sync path (vault / full rebuild)

```bash
# 1) Cursor writes live Finary → Drive finary-balances.json (+ /tmp)
# 2) Newest wallet sqlite at /tmp/wallet-database-live.sqlite
python3 tools/parse_history.py          # optional PDFs → data/history.json
FINARY_JSON=/tmp/finary-balances.json python3 tools/sync_dashboard.py
python3 scripts/seal_vault.py           # Bitwarden passphrase (hidden)
git add data/wallet-snapshot.enc && git commit && git push
```

Ask Cursor: **“sync Finary / rebuild vault”**.

## Encrypted vault (GitHub Pages)

`data/wallet-snapshot.enc` is cold start after unlock. Live Refresh bypasses it once the web app URL is set.
