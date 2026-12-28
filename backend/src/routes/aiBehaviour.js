import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../firebase.js';
import { config } from '../config.js';
import { createAnthropicClient } from '../ai/client.js';
import { spend } from '../ai/spendStore.js';
import { createAiBehaviourRouter } from './aiBehaviourRouter.js';

// Route logic lives in aiBehaviourRouter.js (testable without Firebase or Anthropic credentials).
export default createAiBehaviourRouter({
  db,
  FieldValue,
  anthropic: createAnthropicClient(config.ai),
  model: config.ai.model,
  spend,
});
