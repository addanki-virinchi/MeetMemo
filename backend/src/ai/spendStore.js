import { db } from '../firebase.js';
import { logger } from '../logger.js';
import { createSpend } from './spend.js';

// One counter per server process, shared by every route that calls Claude.
export const spend = createSpend({ db, logger });
