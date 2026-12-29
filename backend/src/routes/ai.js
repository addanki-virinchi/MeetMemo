import { FieldValue, FieldPath } from 'firebase-admin/firestore';
import { db } from '../firebase.js';
import { config } from '../config.js';
import { createAnthropicClient } from '../ai/client.js';
import { createAiRouter } from './aiRouter.js';
import { createDriveUploader } from '../drive/screenshots.js';
import { logger } from '../logger.js';
import { spend } from '../ai/spendStore.js';
import { briefs } from '../ai/briefStore.js';

// Company Google Drive for shared-screen screenshots (F23): off unless all four GDRIVE_* are set.
export const drive = createDriveUploader({ ...config.drive, logger });

// Route logic lives in aiRouter.js (testable without Firebase or Anthropic credentials).
export default createAiRouter({
  db,
  FieldValue,
  FieldPath,
  anthropic: createAnthropicClient(config.ai),
  model: config.ai.model,
  questionsPerWindow: config.ai.questionsPerWindow,
  liveModel: config.ai.liveModel,
  livePerWindow: config.ai.livePerWindow,
  // The two AI workflows are configured separately: the Claude tab answers on demand (Opus 5.6 at
  // low effort by default) and the Cards passes run in the background (Haiku 5.5 at medium).
  // Both defaults apply only when the extension's request names no model or effort.
  assistModel: config.ai.assistModel,
  assistOptions: { defaultEffort: config.ai.assistEffort },
  cardsModel: config.ai.cardsModel,
  cardsOptions: { defaultEffort: config.ai.cardsEffort, sortModel: config.ai.cardsSortModel },
  // Reading the shared screen (F18) runs on its own model and limit.
  screenModel: config.ai.screenModel,
  screenPerWindow: config.ai.screenPerWindow,
  drive,
  spend,
  briefs,
});
