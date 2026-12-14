# Task: set up a Google Drive folder for MeetMemo meeting screenshots

You are an AI agent using the Chrome browser on this computer (Computer Use). You will create and
check a folder in the user's Google Drive by clicking through drive.google.com. Don't use any API,
script, extension or add-on. Follow the steps in order. After each step, report what you saw on
screen, not what you expected to see.

## Settings (fill these in before you start)

| Setting | Value | Default if left blank |
|---|---|---|
| `ROOT_FOLDER` | name of the main folder | `MeetMemo Screenshots` |
| `SUBFOLDERS` | folders to create inside it | `Inbox`, `Meetings`, `Archive` |
| `SHARE_WITH` | email addresses to give access, each with a role (Viewer, Commenter or Editor) | nobody (only the owner has access) |
| `GOOGLE_ACCOUNT` | the Google account that owns the folder | whichever account Chrome is already signed in to; confirm it with the user in step 2 |

## What this setup gives you

```
My Drive
└── <ROOT_FOLDER>
    ├── Inbox      new screenshots go here first
    ├── Meetings   one subfolder per meeting, named "YYYY-MM-DD HHMM <meeting title>"
    ├── Archive    meetings you've finished reviewing
    └── README     a Google Doc that explains the layout (created in step 5)
```

How screenshots get here: the MeetMemo server uploads each new shared screen it reads, signed in as
this Drive's owner, into `<User name> screenshots/<YYYY-MM-DD HHMM meeting title>/` inside the
folder whose ID is in `GDRIVE_FOLDER_ID` (CLAUDE.md, F23). The server creates those folders itself;
the Inbox/Meetings/Archive folders here are for files people add by hand. Connecting the server is
a developer step (`npm run drive:auth`), not part of this guide.

## Rules

- Stop and ask the user before any sign-in, password, two-factor code, account switch, storage
  purchase or plan upgrade, or any request to allow a new app.
- Never delete, move, rename or change the sharing of anything that existed before you started.
  Change only what you create in this task.
- Never set General access to "Anyone with the link" or to an organisation. Keep it **Restricted**.
- Share only with the addresses in `SHARE_WITH`, exactly as written. If an address looks wrong or
  Drive warns that it is outside the organisation, stop and ask.
- If something on screen doesn't match these steps (a different menu, a missing button, an error),
  stop, describe it, and wait. Don't guess.

## Steps

### 1. Open Chrome and Google Drive
1. Bring the Chrome window to the front. If Chrome is not open, open it from the taskbar or Dock.
2. Open a new tab (Ctrl+T on Windows, Cmd+T on Mac).
3. Type `https://drive.google.com/drive/my-drive` in the address bar and press Enter.

Report: whether Drive opened, or a sign-in page appeared (if so, stop and ask the user to sign in).

### 2. Confirm the account and open My Drive
1. Click the round profile picture at the top right. Read the email address shown.
2. Tell the user which account it is and ask them to confirm it is `GOOGLE_ACCOUNT`. Don't go on
   until they confirm. If it is the wrong one, stop: the user switches accounts.
3. Press Escape to close the account menu. In the left sidebar, click **My Drive**.

Report: the account the user confirmed, and that the page heading says "My Drive".

### 3. Check for an existing folder with the same name
1. Click the search bar at the top ("Search in Drive"), type `ROOT_FOLDER` exactly, and press Enter.
2. Look for a folder (folder icon) with exactly that name.

- If one exists: stop and ask the user whether to use it, or to pick a new name. Don't create a
  second folder with the same name.
- If none exists: click **My Drive** in the sidebar again and go on.

### 4. Create the main folder and its subfolders
1. Click **+ New** (top left), then **New folder**.
2. Type `ROOT_FOLDER` and click **Create**.
3. Double-click the new folder to open it. The heading at the top must read
   "My Drive > `ROOT_FOLDER`".
4. For each name in `SUBFOLDERS`: click **+ New → New folder**, type the name, click **Create**.
   Check each new folder appears inside `ROOT_FOLDER`, not in My Drive.

Report: the list of folders now inside `ROOT_FOLDER`.

### 5. Add a README document
1. Inside `ROOT_FOLDER` (not in a subfolder), click **+ New → Google Docs → Blank document**.
   A new tab opens.
2. Click "Untitled document" at the top left, type `README`, and press Enter.
3. Click into the document body and type:

   > MeetMemo screenshots. Inbox: new screenshots, not yet sorted. Meetings: one folder per
   > meeting, named "YYYY-MM-DD HHMM meeting title" (for example "2026-12-14 1530 Acme pricing
   > review"). File names inside it: "HHMMSS what it shows.png". Archive: meetings already
   > reviewed. Screenshots may show other people's information: share them only with people who
   > were on the call or need them, and delete them when they're no longer needed.

4. Close this tab (Ctrl+W / Cmd+W) to go back to Drive. Docs saves the text on its own.

Report: that `README` appears in `ROOT_FOLDER`.

### 6. Set access and permissions
1. Go back to My Drive (sidebar). Right-click `ROOT_FOLDER` → **Share** → **Share**.
2. Under **General access**, check it says **Restricted** ("Only people with access can open with
   the link"). If it says anything else, click it and choose **Restricted**.
3. If `SHARE_WITH` is empty, skip to 6.6.
4. For each address in `SHARE_WITH`: type it in "Add people, groups, and calendar events", pick it
   from the list, then set the role on the right (**Viewer**, **Commenter** or **Editor**, as
   given).
5. Turn on **Notify people** only if the user asked for it, then click **Send** (or **Share**).
   If Drive asks whether to share outside the organisation, stop and ask the user.
6. Open the Share dialog again and check: General access = Restricted, and the people list shows
   only the owner plus `SHARE_WITH` with the right roles. Subfolders and the README inherit these
   settings; don't share them separately.
7. Click the gear icon in the Share dialog (Editor settings), if there is one. Ask the user
   whether Editors may change permissions and share. If the user says no, turn off
   **Editors can change permissions and share**.

Report: General access, and every person listed with their role.

### 7. Check the folder is ready to receive screenshots
1. Open `ROOT_FOLDER` → `Inbox`.
2. Make a test file in it: **+ New → Google Docs → Blank document**, name it
   `upload-test (delete me)`, type `test`, and close the tab. (This tests writing to the folder
   without needing a file on disk. If the user wants a real picture test and has a screenshot file,
   use **+ New → File upload** and pick that file instead.)
3. Check the test file appears in `Inbox` with the owner shown as "me".
4. Right-click the test file → **Move to trash**. Check it is gone from `Inbox`.
5. Click `ROOT_FOLDER` in the heading path. Copy the address bar URL: the part after `/folders/` is
   the folder ID.
6. Check storage: the bottom of the left sidebar shows "X GB of Y GB used". If it is above 90%,
   tell the user that screenshots may fail to save.

### 8. Final report
Give the user:
- the account, the folder path (`My Drive > ROOT_FOLDER`), the full folder URL and the folder ID;
- the subfolders created and the README;
- General access (must be Restricted) and each person with their role;
- the result of the test in step 7 and the storage figure;
- anything you stopped on or skipped, and why.
