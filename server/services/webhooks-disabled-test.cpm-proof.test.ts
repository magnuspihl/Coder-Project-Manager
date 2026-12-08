import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'cpm-webhooks-proof-'));
process.env.DATABASE_PATH = join(dir, 'test.db');
process.env.CODER_WORKSPACE_NAME = 'local-ws';
process.env.CPM_CHECKPOINTS_BASE = join(dir, 'checkpoints');
process.env.CPM_SECRET_KEY = crypto.randomBytes(32).toString('hex');

let W: typeof import('./webhooks.js');

before(async () => {
  await import('../db/index.js');
  W = await import('./webhooks.js');
});
after(() => {
  W?.setWebhookTransport(null);
  rmSync(dir, { recursive: true, force: true });
});

test('a failing test event sent to a disabled target is eventually marked failed, not left pending forever', async () => {
  const target = W.createTarget({
    name: 'recv', url: 'https://receiver.example/hook', secret: 'a-very-long-shared-secret-123', enabled: false,
  });
  W.setWebhookTransport(async () => ({ status: 500, body: 'nope' }));

  const first = await W.sendTestEvent(target.id, 'admin');
  assert.ok(first);
  assert.equal(first!.attempts, 1);

  const base = Date.now();
  // Far beyond the documented ~1 hour retry window.
  for (let h = 1; h <= 12; h++) {
    await W.processDueDeliveries(() => base + h * 3_600_000);
  }

  const [d] = W.listDeliveries(target.id, 10);
  assert.notEqual(d.status, 'pending', `delivery stuck pending after ${d.attempts} attempt(s)`);
});
