# MeetMemo Privacy Policy

**Last updated: December 17, 2026**

MeetMemo is a browser extension for capturing and organizing meeting transcripts and providing optional AI assistance during and after meetings. This policy explains the data the extension handles, the reasons it is used, the services involved, and how you can control or delete it.

## Information MeetMemo handles

- **Account information:** your name, email address, profile picture link, authentication session, and last sign-in time. Password authentication is handled by Google Firebase Authentication; MeetMemo does not store your password.
- **Meeting information:** live caption text, speaker names as shown by the meeting platform, timestamps, meeting codes, platform, and meeting start/last-saved times. MeetMemo supports Google Meet, Zoom web meetings, Microsoft Teams, and supported Upwork meeting pages. It processes meeting captions rather than storing audio or video recordings.
- **Browser storage:** transcript lines waiting for server acknowledgement, account session information, and settings. This enables reliable delivery when a connection is temporarily unavailable. A queued transcript belonging to another account is not transferred to the currently signed-in account.
- **Optional AI data:** when you use an AI feature, the applicable question, conversation context, transcript excerpt or transcript, speaker names and times, and any relevant uploaded context or instructions can be processed to provide the requested answer or recap. The answers, recaps and saved instructions are associated with your account.
- **Optional screen content:** shared-screen reading and screenshot features capture visible screen content only when you enable or invoke the feature. Screenshots from shared-screen reading can be saved to the company's MeetMemo Google Drive folder, where the folder owner may access them. Do not enable this feature for information you are not authorized to capture or share.

MeetMemo does not intentionally collect unrelated browsing activity or meeting chat messages. On supported Upwork pages, it may identify links to meetings for call labeling; it does not save the content of Upwork messages. MeetMemo does not use advertising or analytics trackers. It does not sell your personal information.

## How information is used

Information is used to authenticate you, capture and synchronize your meeting transcripts, show and search saved meetings, provide AI answers and recaps you request or enable, preserve your preferences, and operate and troubleshoot the service. It is not used for advertising, credit decisions or unrelated profiling. When you use optional AI context documents or behavior instructions, the relevant content helps generate responses and tailor their delivery.

## Storage and service providers

The extension communicates with MeetMemo's production service over HTTPS. The service is hosted on Render and uses Google Cloud Firestore for account-scoped storage. Google Firebase Authentication handles sign-in. Meeting content is accessible through the authenticated MeetMemo account that owns it; the service does not create public transcript links.

For AI features, the server sends the information required for that request to Anthropic's Claude API. For live assistance, MeetMemo checks captions for likely questions on the device, sends the relevant question and recent context when enabled, and stores the resulting answer as applicable. AI is optional and can be switched off. Uploaded behavior-instruction files may be read by Claude to extract their text; the saved extracted instructions are kept with your account. Screen reading may involve screenshots being processed for AI assistance and stored in the company's Google Drive as described above. These providers process data to deliver the corresponding features.

The app uses Chrome's built-in translator for its on-device translation feature. The translation feature does not send transcript text to MeetMemo or Anthropic for translation.

## Your choices and privacy controls

- Pause transcript capture in the meeting panel. Resume only when you want to capture again.
- Turn off Claude or auto-answer to stop new live AI assistance; turn off screen reading when you do not want it.
- Delete a meeting from the Meetings page. The saved transcript, AI conversation and recap associated with that meeting are removed from MeetMemo's server. Deletion cannot be undone.
- Restore default AI behavior to remove saved custom behavior instructions.
- Sign out to remove your session from this browser. Signing out alone does not delete previously saved meetings.
- Ask your MeetMemo administrator to delete your account and any remaining account data. For screenshots stored separately in the company's Google Drive, contact the folder owner or administrator to request deletion from that storage location.

Meetings are retained until you delete them. Delivered transcript lines are removed from the local upload queue; lines awaiting a different matching account may remain for up to seven days. Service logs are intended for technical troubleshooting rather than logging transcript or AI response text.

## Meeting participants

Only capture or share meeting content that you have permission to handle. Inform participants that captions are being transcribed and that optional AI or screen-reading features may process relevant information. Obtain any consent required for your circumstances. MeetMemo includes controls for pausing capture and notifying meeting participants.

## Privacy requests and contact

For account deletion, data-access or privacy questions, contact your MeetMemo administrator or the publisher through the support contact shown on the MeetMemo Chrome Web Store listing. Do not post personal details, credentials, or private meeting transcripts in public GitHub issues.

This policy applies to MeetMemo. If its data handling changes, the publisher will update this policy and the corresponding Chrome Web Store disclosures.
