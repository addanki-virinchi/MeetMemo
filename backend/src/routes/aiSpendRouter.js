import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../middleware/error.js';
import { creditSchema } from '../ai/spend.js';

// The signed-in user's own Claude cost counter and credit (F34, ai/spend.js): /v1/ai-spend
const query = z.object({ meeting: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional() });

export function createSpendRouter({ spend }) {
  const router = Router();
  router.get('/', asyncHandler(async (req, res) => {
    res.json(await spend.read(req.user.uid, query.parse(req.query).meeting || null));
  }));
  router.put('/credit', asyncHandler(async (req, res) => {
    res.json(await spend.setCredit(req.user.uid, creditSchema.parse(req.body || {})));
  }));
  return router;
}
