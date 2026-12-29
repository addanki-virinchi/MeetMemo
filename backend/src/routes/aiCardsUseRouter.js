import { Router } from 'express';
import { asyncHandler } from '../middleware/error.js';

// How often the signed-in user opens the cards Claude makes (F38): /v1/ai-cards-use
// Counted from the saved cards of the newest meetings, so calls from before this route count too.
// Close the Conversation is not a card here: its button is in the Claude tab.
const LOOK_BACK = 40; // meetings looked at
const CALLS = 10; // calls with cards that are counted

export function createCardsUseRouter({ db }) {
  const router = Router();
  router.get('/', asyncHandler(async (req, res) => {
    const meetings = await db.collection('meetings').where('ownerId', '==', req.user.uid).orderBy('createdAt', 'desc').limit(LOOK_BACK).get();
    const use = { calls: 0, made: 0, opened: 0 };
    for (let i = 0; i < meetings.docs.length && use.calls < CALLS; i += CALLS) {
      const sets = await Promise.all(meetings.docs.slice(i, i + CALLS).map((m) => m.ref.collection('aiCards').get()));
      for (const cards of sets) {
        if (!cards.size || use.calls >= CALLS) continue;
        use.calls += 1;
        use.made += cards.size;
        use.opened += cards.docs.filter((c) => c.data().opened).length;
      }
    }
    res.json(use);
  }));
  return router;
}
