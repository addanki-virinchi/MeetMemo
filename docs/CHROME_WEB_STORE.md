# Publishing MeetMemo to the Chrome Web Store

How to put the MeetMemo extension on the Chrome Web Store, and how to publish updates. The store copy
must always be built from `main` and talk to the **production** API. The `dev` branch and the dev API
are for testing with the unpacked extension only (see "Branches and environments" below).

Time needed: about 1 hour of work for the first submission, then Google's review (usually 1–3 working
days, longer for a first item that asks for broad permissions). Updates take about 10 minutes plus review.

---

## 0. Before you start (blockers)

Check each one. The submission will be rejected, or the published extension won't work, if any is missing.

1. **The right to publish the panel code.** `content.js` (the in-meeting panel), `background.js` and the
   `*.inline.js` adapters are a prebuilt bundle from another extension, not code written in this repo.
   `manifest.json` still has that extension's `update_url`, and the repo has its `_metadata` folder. Make
   sure the company has a licence that allows publishing it under the MeetMemo name. The Web Store removes
   copied extensions on an intellectual-property complaint, and the developer account can be suspended.
2. **A public privacy policy URL.** The store needs a web address, not a page inside the extension.
   Publish the text of `privacy.html` on a public site (for example a Render Static Site, GitHub Pages or
   the company website) and note the URL. It must say what is collected (meeting captions, screenshots of
   the shared screen when that is turned on, account email), where it goes (the MeetMemo backend, Anthropic
   for the AI features, the company Google Drive for screenshots) and how to delete it.
3. **The production API works.** Open `https://<production-api>/healthz` and check it answers `ok`.
   On Render use a paid plan (Starter or higher) for production: a free instance sleeps after 15 minutes
   and takes about 50 seconds to wake, and the reviewer may give up.
4. **A test account for the reviewer.** Create a MeetMemo account (email and password sign-in) that the
   reviewer can use. Google sign-in may not work for them until step 7 is done.
5. **Images.**
   - At least one screenshot, 1280 × 800 or 640 × 400, PNG or JPEG: the panel in a meeting with
     made-up content (no real customer names or calls).
   - Small promo tile, 440 × 280 (optional, but needed for good placement).
   - The 128 × 128 icon is taken from the package (`icons/meetmemo-128.png`).

---

## 1. Branches and environments

| | Production | Development |
|---|---|---|
| Git branch | `main` (only tested, merged code) | `dev` (all new work) |
| Render service | production API, auto-deploys `main` | dev API, auto-deploys `dev` |
| Firebase project | production project | a separate dev project (never the production one) |
| Extension | Web Store copy, built from `main` | unpacked copy loaded from a `dev` checkout |
| Extension id | given by the Web Store (see step 7) | `gnolicpkknhchlmmfgamghnjcbmpndlf` (from the manifest `key`) |

Flow: work on `dev` → push → the dev API deploys → test with the unpacked extension → merge `dev` into
`main` → the production API deploys → upload a new store package built from `main` (step 8).

Because both branches share the same files, the extension must not hard-code one API address per branch
(a merge would carry the dev address into production). The store package is made production-only when it
is built (step 2).

---

## 2. Build the store package

Build it from `main` only, after GitHub Actions has passed for that commit.

1. GitHub → **Actions** → the latest green **CI** run on `main` → **Artifacts** → download
   `meetmemo-extension-<commit>`. Unzip it into an empty folder.
2. In that folder, edit `manifest.json`:
   - **Delete the `"key"` line.** The store does not accept it and gives the item its own id.
   - **Delete the `"update_url"` line.** The store sets its own.
   - **Raise `"version"`**: it must be higher than every version uploaded before. The first upload can
     be `3.2.0`; after that `3.2.1`, `3.2.2`, … Put the same version in the repo's `manifest.json` on `main`.
3. Check that `meetmemo.config.js` has `apiBaseUrl` set to the **production** API, and that
   `manifest.json` `host_permissions` lists the production API (`https://<production-api>/*`), not the dev
   API and not `localhost`.
4. Check that no `_metadata` folder, `tests`, `backend` or `.env` file is in the folder (the CI package
   already leaves them out).
5. Zip the **contents** of the folder, so that `manifest.json` is at the top level of the zip (not inside
   a subfolder).
6. Test the zip once: `chrome://extensions` → Developer mode → **Load unpacked** → pick the unzipped
   folder. Join a Google Meet call and check that captions appear in the panel and that sign-in works.
   Then remove this copy (it has a different id from the store copy).

---

## 3. Create the developer account (once)

1. Go to https://chrome.google.com/webstore/devconsole and sign in with the **company** Google account
   that should own the extension (not a personal one; the owner can't be changed later).
2. Pay the one-time US $5 registration fee and accept the developer agreement.
3. Turn on 2-step verification for that Google account (required to publish).
4. Under **Account**, fill in the publisher name, contact email (verify it) and, if asked, the trader
   declaration (the company's details, if MeetMemo is offered commercially).

---

## 4. Upload the package

1. Developer Dashboard → **Items** → **New item** → upload the zip from step 2.
2. If the upload is refused, read the message: it is almost always a leftover `key` / `update_url`, a
   version that is not higher than the last upload, or `manifest.json` not at the top of the zip.

---

## 5. Fill in the store listing

**Store listing** tab:
- **Description**: what MeetMemo does in plain words: captures the live captions of Google Meet, Zoom
  (web), Microsoft Teams and Upwork meetings, keeps the transcript, and adds Claude answers, cards and
  recaps. Mention that a MeetMemo account is needed. Don't list unrelated keywords; the store rejects
  keyword stuffing.
- **Category**: Workflow & Planning (or Communication).
- **Language**: English.
- **Screenshots and promo tile** from step 0.5.
- **Homepage URL** and **Support URL**: the company website or support address.

**Privacy** tab (this is where most rejections come from; answer exactly):
- **Single purpose**: "Transcribes the user's online meetings (Google Meet, Zoom web, Microsoft Teams,
  Upwork) from their live captions and gives AI help about the meeting."
- **Permission justifications**:

  | Permission | Justification |
  |---|---|
  | `activeTab` | Captures the meeting tab for the shared-screen reading and Screenshot features, only after the user turns them on or clicks. |
  | `storage` | Saves the user's settings, sign-in session and transcript lines that are waiting to upload. |
  | `unlimitedStorage` | Long meetings produce transcripts larger than the default storage quota; lines are kept until uploaded. |
  | `alarms` | Retries uploading transcript lines after a network error. |
  | `scripting` | Starts caption capture in Upwork meeting pages that are opened inside Upwork's single-page app. |
  | `identity` | Google sign-in to the user's MeetMemo account. |
  | `declarativeContent` | Shows the toolbar button state on supported meeting pages. |
  | `declarativeNetRequest` | Opens Zoom meeting links in Zoom's web client (where captions can be read) and blocks old analytics endpoints. |
  | Host permissions (meeting sites) | Reads the meeting's live captions on Google Meet, Zoom, Microsoft Teams and Upwork. |
  | Host permission (MeetMemo API) | Saves transcripts and requests AI answers from MeetMemo's own server. |
  | Optional `<all_urls>` | Requested only when the user clicks the Screenshot button, to capture the visible meeting tab. |

- **Remote code**: "No, I am not using remote code." (All scripts are in the package; the server only
  returns data.)
- **Data usage**: tick what applies. For MeetMemo that is at least:
  - Personally identifiable information (name, email: the account).
  - Authentication information (the sign-in session).
  - Personal communications (meeting captions/transcripts).
  - Website content (screenshots of the shared screen, when turned on).

  Then tick the three certifications (data not sold, not used for unrelated purposes, not used for
  credit decisions). They must be true.
- **Privacy policy URL**: the public URL from step 0.2.

**Distribution** tab:
- **Visibility**:
  - **Private** if only the company's people should install it. Add their emails (or a Google Group) as
    testers, or, with Google Workspace, choose "everyone in <domain>".
  - **Unlisted** if anyone with the link may install it, but it should not appear in search.
  - **Public** only when it is ready for everyone.

  Start with Private or Unlisted.
- **Regions**: all, unless there is a legal reason not to.
- **Pricing**: Free (payments, if any, are handled by MeetMemo's own account system).

**Test instructions** (in the Privacy or Distribution tab, "Test instructions"): give the reviewer the test
account from step 0.4 and the steps: install, sign in, join a Google Meet call (a second person or a second
browser speaking), open the MeetMemo panel, see the transcript, open the Claude tab and click "Answer Client".

---

## 6. Submit for review

1. **Submit for review**. Tick "publish automatically after approval" only if the production API is ready.
2. You get an email when it is approved or rejected. A rejection names the policy; fix it, raise the
   version if you changed the package, and submit again.

---

## 7. After the first approval: connect the store id to the backend (once)

The store copy has its own id (shown in the Developer Dashboard and in its store URL,
`https://chromewebstore.google.com/detail/<name>/<store-id>`). Until the backend knows it, the store copy
can't call the API or sign in with Google.

1. **Render (production API)** → Environment → `ALLOWED_ORIGINS`: add
   `chrome-extension://<store-id>` (comma-separated, keep the existing value if developers test against
   production). Save; Render restarts the service.
2. **Google Cloud Console** → APIs & Services → Credentials → the OAuth client named in
   `GOOGLE_OAUTH_CLIENT_ID` → **Authorized redirect URIs**: add `https://<store-id>.chromiumapp.org/`.
   Save.
3. **Firebase Console** → Authentication → Settings → **Authorized domains**: add
   `<store-id>.chromiumapp.org` if Google sign-in reports an unauthorized domain.
4. Install from the store, sign in with Google and with email/password, and run the manual checks in
   `CLAUDE.md` ("Tests → Manual checks", at least 1–5 and 13) on Google Meet.

The dev API's `ALLOWED_ORIGINS` keeps only the unpacked id `gnolicpkknhchlmmfgamghnjcbmpndlf`, so the store
copy can never write to the dev environment.

---

## 8. Publishing an update

1. Merge `dev` into `main` only after it has been tested on the dev API.
2. Wait for the GitHub Actions run on `main` to pass and the production API to deploy (Render).
3. Build the package as in step 2 with a **higher version**, and commit that version to `main`'s
   `manifest.json`.
4. Developer Dashboard → the item → **Package** → **Upload new package** → submit for review.
5. Chrome updates installed copies by itself within a few hours of approval. If the update needs a newer
   backend, deploy the backend first: old extension copies keep running for hours after an update is
   published, so the production API must keep working with the previous version (see invariant 9 in
   `CLAUDE.md`).

---

## Common rejection reasons

| Reason given | What to do |
|---|---|
| Excessive or unjustified permissions | Make each justification in step 5 specific to a feature; remove any permission that is not used. |
| Missing or incomplete privacy policy | The policy must name every kind of data ticked under Data usage and who receives it (Anthropic, Google Drive). |
| Functionality could not be verified | Give a working test account and exact test steps; make sure the API is awake (paid Render plan). |
| Keyword spam / misleading description | Describe only what the extension does; mention Zoom/Teams/Meet once each as supported platforms. |
| Intellectual property | See step 0.1. |
