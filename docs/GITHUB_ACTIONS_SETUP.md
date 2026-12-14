# Task: finish and verify GitHub Actions for MeetMemo

You are an AI agent working in a web browser on GitHub and Render. Follow the steps in order.
Report after each step what you saw, not what you expected.

- Repository: https://github.com/addanki-virinchi/MeetMemo (branch `main`)
- Backend host: Render, web service `meetmemo-api` (defined in `render.yaml`)
- Backend URL: https://meetmemo-api.onrender.com

## What this setup does

| On every push to `main` | Done by |
|---|---|
| Run the extension and backend tests, and scan for leaked secrets | GitHub Actions (`.github/workflows/ci.yml`) |
| Build a downloadable copy of the extension | GitHub Actions, job "Package extension" |
| Deploy the backend, only if all checks passed | Render (`autoDeployTrigger: checksPass`) |

It does **not** update the extension inside anyone's Chrome. Each person installs the new copy
(step 5).

No GitHub secrets, deploy hooks or tokens are needed.

## Rules

- Don't edit code, `render.yaml` or the workflow. If something fails, report it.
- Don't create branches or pull requests, and don't turn on branch protection or rulesets. The
  project pushes straight to `main`, and protection would block that.
- Stop and ask the user for any sign-in, two-factor code, payment or plan upgrade, or a request to
  authorize a new app.
- Never read out, copy or change environment variable values in Render.

## Steps

### 1. Confirm the files are on GitHub
Open the repository and check that `.github/workflows/ci.yml` exists on `main`.
If it doesn't, stop: the user has to commit and push it first.

### 2. Check that Actions is enabled
Repository → **Settings → Actions → General**. "Actions permissions" must allow actions (**Allow all
actions and reusable workflows**). If the Settings tab is missing, the signed-in account lacks admin
access: tell the user.

### 3. Check the first run
Repository → **Actions** → workflow **CI** → newest run on `main`. If there is no run, press
**Run workflow**.
Expected: three green jobs: **Extension tests**, **Backend tests**, **Package extension**.
If a job fails, open its failed step and send the user the error text. For a test failure include the
`not ok` lines. Re-run failed jobs once; if the same test fails again it is a real failure.

### 4. Set up Render
1. https://dashboard.render.com → open the service **meetmemo-api**.
2. **If it doesn't exist:** **New → Blueprint** → connect the repository. Render reads `render.yaml`
   and asks for the secret values. Stop here and let the user type them in (the list is in
   `DEPLOYMENT.md`, section 1).
3. **Settings**: Repository is `addanki-virinchi/MeetMemo`, Branch is `main`.
4. **Settings → Auto-Deploy**: set **After CI Checks Pass** and save.
5. Open **Events** (or **Deploys**). The latest deploy should be for the newest commit on `main`.
   If it isn't, use **Manual Deploy → Deploy latest commit** once.

A push that changes nothing under `backend/` may not start a deploy, because the service's root
directory is `backend`. That is expected.

### 5. Get the extension copy
1. Actions → the green run → **Artifacts** → download `meetmemo-extension-<commit>`.
2. Unzip it into a folder that stays put.
3. The user (not you, unless you can control their Chrome) opens `chrome://extensions`, turns on
   **Developer mode**, chooses **Load unpacked** and picks that folder. For later updates, replace the
   folder's contents and press **Reload**, then refresh the meeting tab.

Someone who has cloned the repository can instead run `git pull` and press **Reload**.

### 6. Verify the backend
Open https://meetmemo-api.onrender.com/healthz. Expected: `"ok":true` and a `features` list that
includes `ai-cards`, `ai-screen` and `ai-ask-images`. Then open `/readyz`; expected
`{"ok":true,"firestore":"ok"}`. On the free plan the first request can take about a minute.

## Report back
State: the CI run link and result of each job, the Render Auto-Deploy setting, the commit Render
deployed, the two health responses, and anything you couldn't do.
