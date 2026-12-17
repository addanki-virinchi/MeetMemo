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
2. **A public privacy policy URL.** The standalone [MeetMemo Privacy Policy](https://github.com/addanki-virinchi/MeetMemo/blob/main/docs/PRIVACY_POLICY.md) is publicly readable and based on the extension's policy. Use its URL in the listing after verifying the publisher's data-handling claims and contact route. Keep it synchronized with any future privacy or permission changes.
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

## 2. Build the store package from GitHub

**Do not package or upload until redistribution rights for every bundled component are confirmed (step 0.1).**

1. Merge tested code into `main`. Before each update, commit a manifest `version` higher than the version already uploaded to the Web Store. Wait for the extension and backend CI checks to pass.
2. Open GitHub → **Actions** → **Private Chrome Web Store release** → **Run workflow**. Select `main`, confirm `redistribution_authorized` only after permission has been established, and use `package-only` for the first listing.
3. The workflow reruns the tests and secret scan, checks the production API and required manifest resources, and creates `meetmemo-store.zip` without the legacy manifest `key`, `update_url`, or development files. It does not publish.
4. Download the workflow's `meetmemo-store-<commit>` artifact and extract its outer archive. Upload the inner `meetmemo-store.zip` as-is. The artifact expires after one day; because this repository is public, authorized workflows may create artifacts accessible to other repository users. Do not treat the artifact as private distribution.
5. Once rights are confirmed, test an extracted copy with Chrome's Load unpacked using synthetic meeting content, including transcript sync and sign-in. The store extension ID will differ from this unpacked test copy.

Ordinary CI keeps running extension and backend tests. Its legacy package job is disabled unless the repository variable `CWS_REDISTRIBUTION_AUTHORIZED` is explicitly set to `true` and the run is on `main`. Leave that variable unset for the normal manual release path.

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
- Set **Visibility: Private**, not Public or Unlisted. Unlisted allows anyone who obtains the store link to install.
- In the Developer Dashboard **Account** settings, add only the owner-approved Google accounts as trusted testers. Verify the entire trusted tester list: this list applies to the publisher account, not only MeetMemo. If other private listings require other testers, resolve isolation before submission. Do not add groups or a Workspace domain unless explicitly approved.
- **Regions**: select regions where both approved testers need access.
- **Pricing**: Free (payments, if any, are handled by MeetMemo's own account system).

Private Web Store visibility restricts Store installation, not access to the public GitHub source or the MeetMemo backend.

**Test instructions** (Developer Dashboard → Test instructions):

Create a dedicated non-admin MeetMemo reviewer account with a unique temporary password and only synthetic data. Enter the credentials in the Dashboard's private test instructions, not the public GitHub repository. Before submission, verify the account works on the Store-assigned extension ID and production API.

Suggested reviewer procedure:

1. Install the submitted MeetMemo build and open its toolbar popup. Sign in with the supplied reviewer test account.
2. Open a Google Meet test call with a second participant or browser and inform participants that captions will be captured. Use only invented names and sample dialogue.
3. Open MeetMemo's panel, start capture, and confirm that caption text, speaker names and timestamps appear when a participant speaks. Pause and resume capture, then confirm that only the intended sample content is captured.
4. Open Meetings and verify the saved sample transcript appears.
5. Enable the optional Claude feature, ask a synthetic question based on the transcript, and confirm that an answer is shown. Turn the feature off again. Do not use real customer records.
6. Delete the test meeting and verify it no longer appears. Sign out.

The reviewer account must not grant administrative access, access to another user's transcripts, real meetings, or production credentials. Keep the API responsive and the test account active during review. Disable or rotate the test credentials after review when no longer needed.


---

## 6. Submit for review

1. Confirm step 0 blockers are resolved. After the first upload creates the store item ID, complete the backend and Google sign-in configuration in step 7 and verify the reviewer account works.
2. In the Dashboard verify Private visibility and the exact approved tester list again. Submit for review manually; leave automatic publishing after approval off so the owner can verify the approved listing before making it available.
3. If rejected, fix the named policy issue; raise the manifest version if the package changes and submit again.

---

## 7. After the first upload: connect the store id to the backend (once)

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

1. Merge tested changes to `main`, bump the manifest version, wait for GitHub Actions to pass and the production API to deploy. Confirm redistribution authorization still covers the new package.
2. Use the manual GitHub workflow in step 2. For a manual upload, choose `package-only` and upload the inner ZIP to the existing Dashboard item.
3. Optional automated **draft upload** (existing item only): configure a GitHub Actions environment named `chrome-web-store` with secrets `CWS_CLIENT_ID`, `CWS_CLIENT_SECRET`, `CWS_REFRESH_TOKEN` and variables `CWS_PUBLISHER_ID`, `CWS_EXTENSION_ID`. Protect access to that environment and never commit credentials to the repository. Choose `upload-draft` when dispatching the workflow. The Chrome Web Store API cannot create the first listing; it uploads updates without publishing them.
4. Verify the upload finished, the listing remains Private with only authorized testers, and submit for review manually. Verify the approved item again before publishing. Chrome normally updates installed Store copies automatically; keep the backend compatible with the previous version during rollout.

---

## Common rejection reasons

| Reason given | What to do |
|---|---|
| Excessive or unjustified permissions | Make each justification in step 5 specific to a feature; remove any permission that is not used. |
| Missing or incomplete privacy policy | The policy must name every kind of data ticked under Data usage and who receives it (Anthropic, Google Drive). |
| Functionality could not be verified | Give a working test account and exact test steps; make sure the API is awake (paid Render plan). |
| Keyword spam / misleading description | Describe only what the extension does; mention Zoom/Teams/Meet once each as supported platforms. |
| Intellectual property | See step 0.1. |
