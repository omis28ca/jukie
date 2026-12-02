# Production deployment runbook

This runbook describes the existing dedicated Ubuntu installation. Recheck all paths and settings
before using it: saved storage settings can override the environment, and future deployments may
change the layout. Connect with `ssh pmadmin@10.10.1.215`; commands below run on the server unless
marked otherwise.

## Current installation

| Component | Location or setting |
| --- | --- |
| SSH | `pmadmin@10.10.1.215` |
| LAN URL | `http://music.local`, nginx on port 80; Avahi provides `.local` discovery |
| Application | `/opt/irdj`; systemd unit `irdj.service`, running as `pmadmin` in `apps/server` |
| Configuration | `/opt/irdj/apps/server/.env` (private; do not print, commit or replace it) |
| SQLite | `/var/lib/irdj/irdj.db` |
| Music storage | `/var/lib/irdj/music` at the last deployment; the saved storage selection can override `.env` |
| Frontend | `/opt/irdj/apps/web/dist`, served by the Node server on port 3000 |
| Party DJ Python | `/opt/irdj-dj-venv/bin/python`, set by `/etc/systemd/system/irdj.service.d/party-dj.conf` |
| Proxy | `/etc/nginx/sites-available/irdj`, enabled via `sites-enabled/irdj` |

The unit uses `/usr/local/bin/node`, `NODE_ENV=production` and the `audio` supplementary group.
The last verified versions were Node 22, Python 3.12, mpv 0.37 and FFmpeg 6.1. The application
uses the server's audio device; the deployed output was direct ALSA. The nginx configuration
proxies WebSockets and allows large uploads. Preserve these settings when changing the proxy.
The `.local` name requires mDNS support on clients; check Avahi and LAN/firewall configuration
if it does not resolve.

**Important:** Earlier releases were deployed from local files, leaving modified production files
in the server checkout. Always compare and reconcile the checkout before pulling or overwriting
files; the local worktree may also contain uncommitted work. A production backup was retained under
`/home/pmadmin/irdj-backup-party-dj.YrekgpxD`; it predates Party DJ and is not a substitute for a
fresh backup. The later announcements deployment also has a private backup at
`/home/pmadmin/irdj-backup-announcements.uEHJVsJV`.

## Before an update

1. Agree on the exact commit or release and a maintenance window. Restarting interrupts playback;
   a graceful shutdown can mark the current queue item `stopped`, and resumption is not seamless.
   If it matters, record the current queue item ID from `/api/queue` and arrange with the admin to
   requeue it after the update. Do not blindly change queue rows; the song may have changed before
   shutdown.
2. Inspect `git -C /opt/irdj status --short`, `git -C /opt/irdj diff`, and the untracked files.
   Reconcile any deployed changes against the intended release without discarding them. Stop and
   ask if their ownership or intended disposition is unclear. Never copy an unverified working
   tree over production.
3. Check `systemctl cat irdj`, the effective database/storage configuration, and available disk
   space. Back up the music and artwork separately, including any external storage selected in
   the Admin drawer; the database backup below does not include media. Keep credentials and
   backups private and do not display the admin PIN or `.env`.
4. Create a fresh, private backup **before** changing code or dependencies. The following example
   assumes the database path above. Stop the service before backing up SQLite so no app writes
   occur. `BACKUP` is a new, explicit directory; retain it until the update is accepted.

   ```bash
   umask 077
   BACKUP=$(mktemp -d "$HOME/irdj-backup.XXXXXXXX")
   echo "Backup directory: $BACKUP"
   sudo systemctl stop irdj
   systemctl is-active --quiet irdj && { echo "Service still running; stop here" >&2; exit 1; }

   # Includes untracked source and the built frontend, but not Git internals,
   # installed dependencies or the private environment file.
   tar -C /opt/irdj -czf "$BACKUP/app.tar.gz" \
     --exclude='./.git' --exclude='*/node_modules' --exclude='./apps/server/.env' .
   cp -p /opt/irdj/apps/server/.env "$BACKUP/server.env"
   sudo cp -a /etc/systemd/system/irdj.service "$BACKUP/"
   if test -d /etc/systemd/system/irdj.service.d; then
     sudo cp -a /etc/systemd/system/irdj.service.d "$BACKUP/"
   fi
   sudo cp -a /etc/nginx/sites-available/irdj "$BACKUP/nginx-irdj"
   BACKUP="$BACKUP" python3 - <<'PY'
   import os, sqlite3
   source = sqlite3.connect("file:/var/lib/irdj/irdj.db?mode=ro", uri=True)
   target = sqlite3.connect(os.path.join(os.environ["BACKUP"], "irdj.db"))
   with source, target:
       source.backup(target)
   target.close()
   source.close()
   PY
   tar -tzf "$BACKUP/app.tar.gz" >/dev/null
   BACKUP="$BACKUP" python3 - <<'PY'
   import os, sqlite3
   db = sqlite3.connect("file:" + os.path.join(os.environ["BACKUP"], "irdj.db") + "?mode=ro", uri=True)
   result = db.execute("PRAGMA quick_check").fetchone()[0]
   db.close()
   if result != "ok":
       raise SystemExit("Database backup failed integrity check: " + result)
   print("Database backup integrity: ok")
   PY
   ```

   Verify the archive and database backup are readable before proceeding. If any backup step
   fails, stop and restore service rather than updating. Do not include `.env` or database contents
   in logs, tickets or version control.

## Apply the release

After reconciling the worktree and verifying backups, use a clean, reviewed release. For a
Git-based update, only proceed when the server worktree is clean and its deployed changes are
already included or otherwise deliberately preserved. Fetch the intended branch and use a
fast-forward-only update; verify the resulting commit. If deploying an artifact instead, stage
and inspect it first and explicitly account for added and removed files. Preserve `.env`,
database, storage, systemd overrides and any unrelated server files.

For example, after explicitly confirming the checked-out branch tracks the intended release and
the worktree is clean:

```bash
cd /opt/irdj
git status --short --branch
git fetch
git log --oneline HEAD..@{upstream}
git pull --ff-only
git rev-parse HEAD
```

Stop if there is no appropriate upstream, unexpected incoming changes, or the update is not a
fast-forward; do not force it. For a specific release commit, verify that the resulting commit
matches the approved one before continuing.

With the service still stopped, run the following from the intended release. Install dependencies
from the lockfiles, including Prisma's development dependency, and build the frontend. Updating
Python dependencies is required when the Party DJ requirements change:

```bash
cd /opt/irdj/apps/server
npm ci --include=dev
npm run prisma:generate

cd /opt/irdj/apps/web
npm ci
npm run build

/opt/irdj-dj-venv/bin/python -m pip install -r /opt/irdj/apps/server/src/dj/requirements.txt
/opt/irdj-dj-venv/bin/python -c 'import essentia.standard'
```

For a new installation, install `python3-venv` and create the virtual environment before the pip
step. Retain the systemd override setting `PARTY_DJ_PYTHON`; use `sudo systemctl daemon-reload`
after changing any unit or drop-in. The analyzer also needs `ffprobe`, and transitions need
`ffmpeg` and `mpv`. Party DJ is opt-in; its enabled state and analysis are persisted in SQLite.
Do not enable it or trigger a scan during deployment unless the admin asks.

AI voice shout-outs are separate and optional. To enable them, an admin supplies
`DJ_VOICE_API_KEY` and `DJ_VOICE_ID` in the protected server environment and restarts the service.
Never commit or print the API key. ElevenLabs receives the shout-out text and may charge for use;
the feature queues admin-written messages after the current song.
Saved voice clips are stored under the configured `PLAYER_STATE_FILE` with `.voice-clips` appended;
back up that directory together with SQLite. Old shout-out history does not contain recoverable audio.
Scheduled announcements additionally require a distinct `ANNOUNCEMENT_VOICE_ID` in the protected
server environment; they use the same API key, and generated clips are stored under
`PLAYER_STATE_FILE` with `.scheduled-voices` appended. Include that directory in backups.
On the current mixer, the player-state path must not contain apostrophes, backslashes, colons,
commas, brackets or semicolons. Consult the scheduled announcements section of the README for
playback and retry behavior. Releases before the scheduled-announcement mixer fix mixed through
mpv `lavfi-complex`; clearing it deselected the song's audio track and left mpv silently stalled
until a restart or skip, and the unboosted voice was masked by the ducked music. After deploying,
`node --test test/scheduled-announcement-audio.test.js` in `apps/server` (needs mpv and ffmpeg) measures the
mixed output level rather than player state.

Review schema changes separately. This repository has no tracked Prisma migration history, and
initial setup uses `npm run prisma:push`. Never blindly run `prisma:push` or accept data-loss flags
against production. A schema change requires a tested backup and an explicit rollback plan.

The queue-loop eligibility update requires `deploy/migrations/20261201-queue-loop-eligibility.sql`
on an existing database. Stop the service and back up SQLite first. Apply the SQL **once** to the
configured database (verify the `QueueItem` table does not already have `loopEligible`), regenerate
the Prisma client with `npm run prisma:generate` in `apps/server`, and then start the updated service.
Restore the database backup and previous application files if rolling back. The migration defaults
all existing queue entries to one-time playback because their origins cannot be reliably determined;
reload the desired mood after upgrading to populate loop-eligible entries.

Start the service and check it:

```bash
sudo systemctl start irdj
systemctl is-active irdj
sudo journalctl -u irdj -n 100 --no-pager
curl -fsS http://127.0.0.1:3000/api/player
curl -fsS http://127.0.0.1:3000/ -o /dev/null
curl -fsS http://music.local/ -o /dev/null
curl -s -o /dev/null -w 'Unauthenticated DJ status: %{http_code}\n' http://127.0.0.1:3000/api/admin/party-dj
systemctl show irdj -p Environment --value | grep -o 'PARTY_DJ_PYTHON=[^ ]*'
```

Check the homepage from another LAN client, audio output, and the queue. Confirm that
`GET /api/admin/party-dj` rejects unauthenticated requests and that an admin can view Party DJ
status in the Admin drawer. Do not expose the PIN in commands, logs or output. Confirm the
expected enabled state rather than changing it. If changing nginx, also run `sudo nginx -t`
before reloading it; inspect `systemctl status nginx avahi-daemon` if LAN access fails.

## Rollback

If verification fails, stop the service and preserve diagnostic logs. Restore the backed-up
application files and configuration deliberately, including removing only known files introduced
by the failed release; extracting an old archive alone will not remove new files. Restore unit or
nginx settings only if changed, then reload systemd and validate nginx as appropriate. Reinstall
the old release's Node and Python dependencies and regenerate its Prisma client before starting.

Code rollback does **not** undo database changes. If a schema or data change occurred, decide
whether restoring the SQLite backup is necessary; restoring it discards all queue, library and
settings changes since that snapshot. Stop the service before any database restore, preserve the
current database first, and obtain approval for that data loss. Do not overwrite or delete the
music library. Restart and repeat the health checks above; report any unresolved failure.
