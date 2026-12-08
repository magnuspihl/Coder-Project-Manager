import { Router, Request, Response } from 'express';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import {
  TASK_EVENT_TYPES,
  MIN_SECRET_LENGTH,
  listTargets,
  getTarget,
  createTarget,
  updateTarget,
  deleteTarget,
  listDeliveries,
  sendTestEvent,
  validateWebhookUrl,
  validateSecret,
  normalizeEventTypes,
  normalizeWorkspaces,
  normalizeName,
  type TaskEventType,
} from '../services/webhooks.js';

/**
 * Outgoing webhook targets (services/webhooks.ts). Deployment-wide, so every
 * route is admin-only: a target receives events for every user's tasks. The
 * signing secret is write-only — accepted on create/update, never returned.
 */
const router = Router();

router.use('/webhooks', requireAuth, requireAdmin);

/** GET /api/webhooks — targets (without secrets) and the subscribable event types. */
router.get('/webhooks', (_req: Request, res: Response) => {
  res.json({ targets: listTargets(), eventTypes: TASK_EVENT_TYPES, minSecretLength: MIN_SECRET_LENGTH });
});

/** POST /api/webhooks — add a target. */
router.post('/webhooks', (req: Request, res: Response) => {
  const name = normalizeName(req.body?.name);
  if (!name) { res.status(400).json({ error: 'name is required (max 80 characters)' }); return; }
  const urlError = validateWebhookUrl(req.body?.url);
  if (urlError) { res.status(400).json({ error: urlError }); return; }
  const secretError = validateSecret(req.body?.secret);
  if (secretError) { res.status(400).json({ error: secretError }); return; }
  const [eventTypes, typesError] = normalizeEventTypes(req.body?.eventTypes);
  if (typesError) { res.status(400).json({ error: typesError }); return; }
  const [workspaces, wsError] = normalizeWorkspaces(req.body?.workspaces);
  if (wsError) { res.status(400).json({ error: wsError }); return; }

  const target = createTarget({
    name,
    url: req.body.url,
    secret: req.body.secret,
    enabled: req.body?.enabled !== false,
    eventTypes,
    workspaces,
    createdBy: req.user?.username ?? null,
  });
  res.status(201).json({ target });
});

/** PATCH /api/webhooks/:id — any subset of name, url, secret (rotate), enabled, eventTypes, workspaces. */
router.patch('/webhooks/:id', (req: Request, res: Response) => {
  const patch: {
    name?: string; url?: string; secret?: string; enabled?: boolean;
    eventTypes?: TaskEventType[] | null; workspaces?: string[] | null;
  } = {};
  const body = req.body ?? {};

  if (body.name !== undefined) {
    const name = normalizeName(body.name);
    if (!name) { res.status(400).json({ error: 'name must be 1-80 characters' }); return; }
    patch.name = name;
  }
  if (body.url !== undefined) {
    const urlError = validateWebhookUrl(body.url);
    if (urlError) { res.status(400).json({ error: urlError }); return; }
    patch.url = body.url;
  }
  // Blank means "keep the current secret" — the UI never has it to send back.
  if (typeof body.secret === 'string' && body.secret.trim() !== '') {
    const secretError = validateSecret(body.secret);
    if (secretError) { res.status(400).json({ error: secretError }); return; }
    patch.secret = body.secret;
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') { res.status(400).json({ error: 'enabled must be a boolean' }); return; }
    patch.enabled = body.enabled;
  }
  if (body.eventTypes !== undefined) {
    const [eventTypes, err] = normalizeEventTypes(body.eventTypes);
    if (err) { res.status(400).json({ error: err }); return; }
    patch.eventTypes = eventTypes;
  }
  if (body.workspaces !== undefined) {
    const [workspaces, err] = normalizeWorkspaces(body.workspaces);
    if (err) { res.status(400).json({ error: err }); return; }
    patch.workspaces = workspaces;
  }

  const target = updateTarget(req.params.id, patch);
  if (!target) { res.status(404).json({ error: 'Webhook not found' }); return; }
  res.json({ target });
});

/** DELETE /api/webhooks/:id — removes the target and its delivery history. */
router.delete('/webhooks/:id', (req: Request, res: Response) => {
  if (!deleteTarget(req.params.id)) { res.status(404).json({ error: 'Webhook not found' }); return; }
  res.json({ ok: true });
});

/** GET /api/webhooks/:id/deliveries — the target's most recent deliveries. */
router.get('/webhooks/:id/deliveries', (req: Request, res: Response) => {
  if (!getTarget(req.params.id)) { res.status(404).json({ error: 'Webhook not found' }); return; }
  const limit = parseInt(String(req.query.limit ?? '50'), 10);
  res.json({ deliveries: listDeliveries(req.params.id, Number.isFinite(limit) ? limit : 50) });
});

/** POST /api/webhooks/:id/test — send a webhook.test event now and report the receiver's answer. */
router.post('/webhooks/:id/test', async (req: Request, res: Response) => {
  const delivery = await sendTestEvent(req.params.id, req.user?.username ?? null);
  if (!delivery) { res.status(404).json({ error: 'Webhook not found' }); return; }
  res.json({ delivery });
});

export default router;
