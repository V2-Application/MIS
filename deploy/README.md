# Auto-deploy (push to `main` → server updates itself)

```
git push ─► GitHub Actions ─► self-hosted runner ON the MIS server
                                 1. checkout, npm ci, npm test (mis-service)
                                 2. npm run build (frontend)            ── fails? live app untouched
                                 3. deploy\deploy.ps1 → E:\AKASH\MIS_APPLICATION
                                    stop → copy code + dist → install deps if changed
                                    → restart ml-engine if its code changed → pm2 start → health check
```

The runner calls out to GitHub, so the server needs **no open port and no SSH**.
`.env` files, `node_modules`, `venv`, `logs` and `uploads` on the server are never overwritten.

## One-time setup on the server

Run in an **Administrator PowerShell** on the MIS server.

### 1. Node 22, Python 3.12, PM2

```powershell
node --version        # must be v22.x
py -3.12 --version
npm install -g pm2
[Environment]::SetEnvironmentVariable('PM2_HOME', 'C:\pm2', 'Machine')   # same PM2 for you and the runner
```

Open a new PowerShell afterwards so `PM2_HOME` is picked up.

### 2. Stop the manual windows

Close the two `npm start` / `npm run serve` windows (Ctrl+C). From now on PM2 runs them.
Make sure `mis-service\.env` (and `frontend\.env` if any) exist in `E:\AKASH\MIS_APPLICATION` - the deploy keeps them.

### 3. Install the GitHub runner

GitHub → **V2-Application/MIS → Settings → Actions → Runners → New self-hosted runner → Windows**.
Follow the download commands it shows (into `C:\actions-runner`), then configure with the label `mis-server`
and run it as a service **under the Windows user that owns `E:\AKASH\MIS_APPLICATION`**:

```powershell
cd C:\actions-runner
.\config.cmd --url https://github.com/V2-Application/MIS --token <TOKEN-FROM-GITHUB-PAGE> `
  --labels mis-server --runasservice --windowslogonaccount "<DOMAIN\user>" --windowslogonpassword "<password>"
```

(Don't use the default `NT AUTHORITY\NETWORK SERVICE` account: it can't see your user's Node/Python/PM2 and
may not be able to write to `E:\AKASH`.)

### 4. App folder location (only if it is not `E:\AKASH\MIS_APPLICATION`)

GitHub → **Settings → Secrets and variables → Actions → Variables** → add `MIS_APP_DIR` = the folder.
(`MIS_PM2_HOME` likewise if you used something other than `C:\pm2`.)

### 5. First deploy

GitHub → **Actions → Deploy MIS → Run workflow**, or just push to `main`.

### 6. Start after a server reboot

PM2 does not start itself on Windows. Either:

```powershell
npm install -g pm2-windows-startup
pm2-startup install          # resurrects the saved list (pm2 save is done by every deploy) at logon
```

or create a Task Scheduler task "At startup" running `pm2 resurrect` as the same user.
The runner service starts by itself, and any push redeploys too.

## Day to day

```powershell
pm2 ls                          # status
pm2 logs mis-service            # live log (ml-engine log: ml-engine\logs\uvicorn.err.log)
pm2 restart mis-service
```

Deploy log: GitHub → Actions → the run. A deploy that fails tests or the frontend build changes nothing on
the server. A failed health check after the restart fails the run and prints the last 60 log lines.
`E:\AKASH\MIS_APPLICATION\.deployed-sha` is the commit that is live.
