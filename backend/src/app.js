import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { config } from './config.js';
import { requireAuth } from './middleware/auth.js';
import { cacheStats } from './ai/cacheStats.js';
import { checkFirestore, db } from './firebase.js';
import { errorHandler, notFound } from './middleware/error.js';
import authRouter from './routes/auth.js';
import usersRouter from './routes/users.js';
import meetingsRouter from './routes/meetings.js';
import aiRouter, { drive } from './routes/ai.js';
import contextDocsRouter from './routes/contextDocs.js';
import aiBehaviourRouter from './routes/aiBehaviour.js';
import { createSpendRouter } from './routes/aiSpendRouter.js';
import { createCardsUseRouter } from './routes/aiCardsUseRouter.js';
import { spend } from './ai/spendStore.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(cors({
    origin: (origin, cb) => (!origin || config.allowedOrigins.includes(origin) ? cb(null, true) : cb(null, false)),
    allowedHeaders: ['Authorization', 'Content-Type'],
  }));
  // Context documents carry whole files (base64 PDFs/images); everything else stays at 5 MB.
  app.use('/v1/context-docs', express.json({ limit: '15mb' }));
  app.use('/v1/ai-behaviour', express.json({ limit: '15mb' }));
  // Pictures attached to a question (up to 4) and shared-screen frames (F17, F18).
  app.use('/v1/meetings/:id/ai', express.json({ limit: '24mb' }));
  app.use(express.json({ limit: '5mb' }));
  app.use(rateLimit({ windowMs: config.rateLimit.windowMs, limit: config.rateLimit.max, standardHeaders: true, legacyHeaders: false }));

  // features lets the extension tell an outdated deployment from a missing meeting.
  // commit: what Render runs, compared with main every hour (.github/scripts/live-server.mjs, F42).
  app.get('/healthz', (req, res) => res.json({ ok: true, commit: process.env.RENDER_GIT_COMMIT?.slice(0, 7), features: ['ai-ask', 'ai-live', 'ai-assist', 'ai-assist-concerns', 'context-docs', 'ai-behaviour', 'ai-cards', 'ai-screen', 'ai-ask-images', 'ai-stats', 'ai-claude-log', 'screen-drive', 'ai-cards-sort', 'ai-cards-ready', 'ai-cards-log', 'ai-cards-close', 'ai-spend', 'ai-brief', 'ai-cards-use', 'ai-usage'] }));
  // Readiness: also proves Firestore is reachable with the configured credentials.
  app.get('/readyz', async (req, res) => {
    const r = await checkFirestore();
    res.status(r.ok ? 200 : 503).json({ ok: r.ok, firestore: r.ok ? 'ok' : { code: r.code, hint: r.hint } });
  });
  app.use('/v1/auth', authRouter);
  app.use('/v1/users', requireAuth, usersRouter);
  // Cache hit and miss counts of this server process (F19), and Drive upload counts (F23): no user data.
  app.get('/v1/ai-stats', requireAuth, (req, res) => res.json({ ...cacheStats(), drive: drive.stats() }));
  app.use('/v1/meetings/:id/ai', requireAuth, aiRouter); // before the meetings router; disjoint paths
  app.use('/v1/meetings', requireAuth, meetingsRouter);
  app.use('/v1/context-docs', requireAuth, contextDocsRouter);
  app.use('/v1/ai-behaviour', requireAuth, aiBehaviourRouter);
  app.use('/v1/ai-spend', requireAuth, createSpendRouter({ spend })); // the user's own cost counter (F34)
  app.use('/v1/ai-cards-use', requireAuth, createCardsUseRouter({ db })); // cards made and opened (F38)

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
