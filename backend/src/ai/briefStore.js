import { db } from '../firebase.js';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { createAnthropicClient } from './client.js';
import { createBriefs } from './brief.js';
import { spend } from './spendStore.js';

// One per server process, shared by the meetings, documents and AI routes.
export const briefs = createBriefs({ db, anthropic: createAnthropicClient(config.ai), spend, logger });
