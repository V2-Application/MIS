# Auto-deploy (push → server updates itself)

| Push to | Environment | Runner label | Folder                          | Ports (service / frontend) | PM2 names                          |
|---------|-------------|--------------|---------------------------------|----------------------------|------------------------------------|
| `main`  | prod        | `mis-server` | `E:\AKASH\MIS_APPLICATION`      | 3101 / 5174                | `mis-service`, `mis-frontend`      |
| `dev`   | dev         | `mis-dev`    | `E:\AKASH\MIS_APPLICATION_DEV`  | 3102 / 5175                | `mis-dev-service`, `mis-dev-frontend` |

The service is the Python ml-engine (the Node mis-service was merged into it on 02-Dec-2026); the
PM2 name `mis-service` is kept so an existing PM2 setup restarts in place.

Steps 1-8 below set up **prod**. The dev environment is the same steps with the changes listed in
[Dev environment](#dev-environment) at the end.

```
git push ─► GitHub Actions ─► self-hosted runner ON the MIS server
                                 1. checkout, Python unit tests + import check (ml-engine)
                                 2. npm run build (frontend)            ── fails? live app untouched
                                 3. deploy\deploy.ps1 → E:\AKASH\MIS_APPLICATION
                                    stop → copy code + dist → install deps if changed
                                    → pm2 start → health check
```

The runner calls out to GitHub, so the server needs **no open port and no SSH**.
`.env` files, `node_modules`, `venv`, `logs` and `uploads` on the server are never overwritten.

## One-time setup on the server

Do the steps **in this order**, logged in as the Windows user that will own the app. The runner
remembers the PATH at the moment you configure it (step 6), so Node, PM2 and Python must be installed before that.

### 1. Tools

```powershell
node --version                    # v22.x - only builds and serves the frontend
git --version
py install 3.12                   # Python 3.12 - pandas 2.1.4 does not install on 3.13/3.14
npm install -g pm2
[Environment]::SetEnvironmentVariable('PM2_HOME', 'C:\pm2', 'User')      # one PM2 for you and the runner
```

Close and reopen PowerShell so `PM2_HOME` is picked up.

### 2. Get the code

```powershell
cd E:\AKASH
git clone https://github.com/V2-Application/MIS.git MIS_APPLICATION
```

(If `E:\AKASH\MIS_APPLICATION` already exists with the app in it, keep it; skip the clone.)
This clone is only for the first setup. **After that, do not `git pull` on the server** - each push deploys by itself.

### 3. Config files (not in git)

Copy from your PC, or fill in from the example:

```powershell
cd E:\AKASH\MIS_APPLICATION
copy ml-engine\.env.example ml-engine\.env      # then edit: Snowflake, JWT, mail, Claude key...
# also frontend\.env if your PC has one
```

Check in `ml-engine\.env`: `PORT=3101`, `MIS_FRONT_DOOR=1` and `DUMP_SCHEDULER_ENABLED=1` (production only - see the main README).

### 4. Install and test once by hand

```powershell
cd E:\AKASH\MIS_APPLICATION\ml-engine
py -3.12 -m venv venv
.\venv\Scripts\python -m pip install -r requirements.txt

cd ..\frontend;     npm ci;  npm run build

cd ..
pm2 start deploy\ecosystem.config.js
pm2 ls                                   # mis-service and mis-frontend: online
pm2 logs mis-service --lines 40          # wait for "Application startup complete"
```

Open `http://localhost:5174` and log in. If that works, the server is good. Close any old
"MIS app" / "MIS frontend" windows from an old restart-mis.bat: PM2 runs the app from now on.

### 5. Start the app when the server reboots

```powershell
pm2 save
.\register-restart-task.bat
```

That creates Task Scheduler folder `\MIS APPLICATION\` with two hidden tasks (SYSTEM, no windows):
**MIS Start at Boot** (`pm2 resurrect` at startup) and **MIS Restart** (click Run to restart both).

<details><summary>Old manual version (before 07-Dec-2026)</summary>

```powershell
$pm2 = "$env:APPDATA\npm\pm2.cmd"
$act = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c set PM2_HOME=C:\pm2&& `"$pm2`" resurrect"
$trg = New-ScheduledTaskTrigger -AtStartup
Register-ScheduledTask -TaskName 'MIS PM2 resurrect' -Action $act -Trigger $trg `
  -User "$env:USERDOMAIN\$env:USERNAME" -Password (Read-Host 'Windows password') -RunLevel Highest
```

</details>

### 6. GitHub runner

GitHub → **V2-Application/MIS → Settings → Actions → Runners → New self-hosted runner → Windows**.
Run the download commands it shows (into `C:\actions-runner`), then, in an **Administrator** PowerShell:

```powershell
cd C:\actions-runner
.\config.cmd --url https://github.com/V2-Application/MIS --token <TOKEN-FROM-THAT-PAGE> `
  --labels mis-server --runasservice --windowslogonaccount "$env:USERDOMAIN\$env:USERNAME" --windowslogonpassword "<password>"
```

It must run as **your user** (same as steps 1-5), not the default `NETWORK SERVICE`.
The runner now shows **Idle** (green) on the GitHub Runners page.

If you install or change Node/PM2/Python later: edit `C:\actions-runner\.path` (or re-run config) and
restart the service `actions.runner.*` in `services.msc`.

### 7. Only if the folder is not `E:\AKASH\MIS_APPLICATION`

GitHub → **Settings → Secrets and variables → Actions → Variables**: `MIS_APP_DIR` = the folder
(`MIS_PM2_HOME` too, if not `C:\pm2`).

### 8. First automatic deploy

GitHub → **Actions → Deploy MIS → Run workflow** (or push to `main`). Watch the run; the last step
prints `service     :3101 OK` and `frontend    :5174 OK`.

## Dev environment

Push to `dev` → deploys `E:\AKASH\MIS_APPLICATION_DEV` and restarts `mis-dev-service` / `mis-dev-frontend`.
Prod is not touched. Same steps as above, with these differences:

* **Step 2** - clone the dev branch into its own folder:
  `git clone -b dev https://github.com/V2-Application/MIS.git MIS_APPLICATION_DEV`
* **Step 3** - in `MIS_APPLICATION_DEV\ml-engine\.env` change these (needed when dev and prod share a machine;
  the deploy refuses to run dev on prod's ports there):
  ```
  PORT=3102
  RT_COOKIE_NAME=mis_dev_rt        # else logging in to dev on the same host logs you out of prod
  DUMP_SCHEDULER_ENABLED=0         # prod fires the schedules; dev on too = every dump twice
  ```
  Dev reads the same Snowflake as prod unless you point its `.env` at other databases.
* **Step 4** - start it as dev: `$env:MIS_ENV='dev'; pm2 start deploy\ecosystem.config.js`, then open `http://localhost:5175`.
* **Step 5** - nothing extra: `pm2 save` stores prod and dev together, one resurrect brings both back.
* **Step 6** - the runner needs the label `mis-dev`:
  * **Same machine as prod:** GitHub → Settings → Actions → Runners → click the runner → add label `mis-dev`
    (one runner, labels `mis-server` + `mis-dev`).
  * **Separate dev machine:** install a runner there with `--labels mis-dev`.
* **Step 7** - other folder: repository variable `MIS_DEV_APP_DIR`.
* **Step 8** - Actions → Deploy MIS → Run workflow → branch `dev`, or push to `dev`.

Usual flow: work on `dev`, push, check on :5175; when happy, merge `dev` into `main` and push → prod.

## Day to day

```powershell
pm2 ls                          # status
pm2 logs mis-service            # live log
pm2 restart mis-service
pm2 logs mis-dev-service        # dev
```

A deploy that fails tests or the frontend build changes nothing on the server. A failed health check
after the restart fails the run and prints the last 60 log lines.
`E:\AKASH\MIS_APPLICATION\.deployed-sha` is the commit that is live.
