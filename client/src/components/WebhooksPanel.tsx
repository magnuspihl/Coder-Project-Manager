import { useEffect, useState } from 'react';
import {
  getWebhooks,
  createWebhook,
  updateWebhook,
  deleteWebhook,
  getWebhookDeliveries,
  sendWebhookTest,
  type WebhookTarget,
  type WebhookDelivery,
  type WebhookEventType,
  type WebhookInput,
} from '../api/client';

/**
 * Admin-only management of outgoing webhook targets (docs/SPEC.md §12). Each
 * target gets signed task events; the secret is write-only, like the Claude
 * subscription tokens next door.
 */

const inputCls = 'w-full text-sm px-2 py-1.5 rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 placeholder-gray-400';
const btnCls = 'text-xs px-2 py-1 rounded border border-gray-300 dark:border-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50';

function randomSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

interface Draft {
  name: string;
  url: string;
  secret: string;
  enabled: boolean;
  /** Empty = all. */
  eventTypes: WebhookEventType[];
  /** Comma-separated workspace names or ids; empty = all. */
  workspaces: string;
}

const emptyDraft: Draft = { name: '', url: '', secret: '', enabled: true, eventTypes: [], workspaces: '' };

function toInput(d: Draft, includeBlankSecret: boolean): WebhookInput {
  const input: WebhookInput = {
    name: d.name.trim(),
    url: d.url.trim(),
    enabled: d.enabled,
    eventTypes: d.eventTypes.length ? d.eventTypes : null,
    workspaces: d.workspaces.split(',').map(w => w.trim()).filter(Boolean),
  };
  if (d.secret.trim() || includeBlankSecret) input.secret = d.secret.trim();
  if (!input.workspaces?.length) input.workspaces = null;
  return input;
}

function TargetForm({
  draft, setDraft, eventTypes, minSecretLength, secretHint, saving, submitLabel, onSubmit, onCancel,
}: {
  draft: Draft;
  setDraft: (d: Draft) => void;
  eventTypes: WebhookEventType[];
  minSecretLength: number;
  /** Set when editing: the secret field may be left blank to keep the current one. */
  secretHint?: string;
  saving: boolean;
  submitLabel: string;
  onSubmit: () => void;
  onCancel?: () => void;
}) {
  const [showSecret, setShowSecret] = useState(false);
  const toggleType = (t: WebhookEventType) =>
    setDraft({ ...draft, eventTypes: draft.eventTypes.includes(t) ? draft.eventTypes.filter(x => x !== t) : [...draft.eventTypes, t] });

  return (
    <form
      className="space-y-2"
      onSubmit={e => { e.preventDefault(); onSubmit(); }}
    >
      <input className={inputCls} placeholder="Name (e.g. agent-box)" maxLength={80}
        value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} />
      <input className={`${inputCls} font-mono`} placeholder="https://receiver.example/cpm-webhook"
        value={draft.url} onChange={e => setDraft({ ...draft, url: e.target.value })} />
      <div className="flex gap-1.5">
        <input
          className={`${inputCls} font-mono`}
          type={showSecret ? 'text' : 'password'}
          autoComplete="off"
          spellCheck={false}
          placeholder={secretHint ? `Replace signing secret (blank keeps …${secretHint})` : `Signing secret (min ${minSecretLength} characters)`}
          value={draft.secret}
          onChange={e => setDraft({ ...draft, secret: e.target.value })}
        />
        <button type="button" className={btnCls}
          title="Fill in a random 256-bit secret. Copy it to the receiver before saving — it cannot be shown again."
          onClick={() => { setDraft({ ...draft, secret: randomSecret() }); setShowSecret(true); }}>
          Generate
        </button>
      </div>
      {showSecret && draft.secret && (
        <p className="text-xs text-amber-700 dark:text-amber-400">
          Copy this secret to the receiver now — once saved it is encrypted and never shown again.
        </p>
      )}
      <div>
        <div className="text-xs text-gray-500 dark:text-gray-400 mb-1">Events (none checked = all)</div>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {eventTypes.map(t => (
            <label key={t} className="flex items-center gap-1.5 text-xs text-gray-700 dark:text-gray-300 font-mono">
              <input type="checkbox" checked={draft.eventTypes.includes(t)} onChange={() => toggleType(t)} />
              {t}
            </label>
          ))}
        </div>
      </div>
      <input className={inputCls} placeholder="Only these workspaces (comma-separated names or ids; blank = all)"
        value={draft.workspaces} onChange={e => setDraft({ ...draft, workspaces: e.target.value })} />
      <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
        <input type="checkbox" checked={draft.enabled} onChange={e => setDraft({ ...draft, enabled: e.target.checked })} />
        Enabled
      </label>
      <div className="flex items-center gap-1.5">
        <button type="submit" disabled={saving}
          className="text-xs px-2.5 py-1 rounded bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50">
          {saving ? 'Saving…' : submitLabel}
        </button>
        {onCancel && <button type="button" className={btnCls} onClick={onCancel}>Cancel</button>}
      </div>
    </form>
  );
}

function statusColor(d: WebhookDelivery): string {
  if (d.status === 'delivered') return 'text-green-600 dark:text-green-400';
  if (d.status === 'failed') return 'text-red-600 dark:text-red-400';
  return 'text-amber-700 dark:text-amber-400';
}

function Deliveries({ targetId, refreshKey }: { targetId: string; refreshKey: number }) {
  const [rows, setRows] = useState<WebhookDelivery[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    getWebhookDeliveries(targetId, 25)
      .then(({ deliveries }) => setRows(deliveries))
      .catch(err => setError((err as Error).message || 'Failed to load deliveries'));
  }, [targetId, refreshKey]);

  if (error) return <p className="text-xs text-red-600 dark:text-red-400">{error}</p>;
  if (!rows) return <p className="text-xs text-gray-500 dark:text-gray-400">Loading…</p>;
  if (rows.length === 0) return <p className="text-xs text-gray-500 dark:text-gray-400">No deliveries yet.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead>
          <tr className="text-left text-gray-500 dark:text-gray-400">
            <th className="py-1 pr-2 font-normal">When</th>
            <th className="py-1 pr-2 font-normal">Event</th>
            <th className="py-1 pr-2 font-normal">Task</th>
            <th className="py-1 pr-2 font-normal">Status</th>
            <th className="py-1 pr-2 font-normal">Code</th>
            <th className="py-1 pr-2 font-normal">Tries</th>
            <th className="py-1 font-normal">Last error</th>
          </tr>
        </thead>
        <tbody className="text-gray-700 dark:text-gray-300">
          {rows.map(d => (
            <tr key={d.id} className="border-t border-gray-100 dark:border-gray-800 align-top">
              <td className="py-1 pr-2 whitespace-nowrap">{new Date(d.createdAt).toLocaleString()}</td>
              <td className="py-1 pr-2 font-mono whitespace-nowrap">{d.eventType}</td>
              <td className="py-1 pr-2 max-w-[10rem] truncate" title={d.taskId ?? ''}>
                {d.taskTitle ?? (d.taskId ? d.taskId.slice(0, 8) : '—')}{d.sequence != null ? ` #${d.sequence}` : ''}
              </td>
              <td className={`py-1 pr-2 whitespace-nowrap ${statusColor(d)}`}
                title={d.nextAttemptAt ? `next attempt ${new Date(d.nextAttemptAt).toLocaleString()}` : undefined}>
                {d.status}
              </td>
              <td className="py-1 pr-2">{d.lastStatusCode ?? '—'}</td>
              <td className="py-1 pr-2">{d.attempts}</td>
              <td className="py-1 max-w-[14rem] truncate" title={d.lastError ?? ''}>{d.lastError ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function WebhooksPanel() {
  const [targets, setTargets] = useState<WebhookTarget[]>([]);
  const [eventTypes, setEventTypes] = useState<WebhookEventType[]>([]);
  const [minSecretLength, setMinSecretLength] = useState(16);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [saving, setSaving] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<Draft>(emptyDraft);
  const [openId, setOpenId] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [testing, setTesting] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<Record<string, WebhookDelivery>>({});

  const reload = () =>
    getWebhooks()
      .then(r => { setTargets(r.targets); setEventTypes(r.eventTypes); setMinSecretLength(r.minSecretLength); })
      .catch(err => setError((err as Error).message || 'Failed to load webhooks'))
      .finally(() => setLoading(false));

  useEffect(() => { reload(); }, []);

  const handleAdd = async () => {
    setSaving(true);
    setError('');
    try {
      await createWebhook(toInput(draft, true));
      setDraft(emptyDraft);
      await reload();
    } catch (err) {
      setError((err as Error).message || 'Failed to add webhook');
    } finally {
      setSaving(false);
    }
  };

  const startEdit = (t: WebhookTarget) => {
    setEditingId(t.id);
    setEditDraft({
      name: t.name, url: t.url, secret: '', enabled: t.enabled,
      eventTypes: t.eventTypes ?? [], workspaces: (t.workspaces ?? []).join(', '),
    });
    setError('');
  };

  const handleSaveEdit = async (id: string) => {
    setSaving(true);
    setError('');
    try {
      await updateWebhook(id, toInput(editDraft, false));
      setEditingId(null);
      await reload();
    } catch (err) {
      setError((err as Error).message || 'Failed to save webhook');
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (t: WebhookTarget) => {
    try {
      await updateWebhook(t.id, { enabled: !t.enabled });
      await reload();
    } catch (err) {
      setError((err as Error).message || 'Failed to update webhook');
    }
  };

  const handleDelete = async (t: WebhookTarget) => {
    if (!confirm(`Remove webhook "${t.name}"? Its delivery history is deleted too.`)) return;
    try {
      await deleteWebhook(t.id);
      await reload();
    } catch (err) {
      setError((err as Error).message || 'Failed to remove webhook');
    }
  };

  const handleTest = async (t: WebhookTarget) => {
    setTesting(t.id);
    try {
      const { delivery } = await sendWebhookTest(t.id);
      setTestResult(prev => ({ ...prev, [t.id]: delivery }));
      setRefreshKey(k => k + 1);
      await reload();
    } catch (err) {
      setError((err as Error).message || 'Failed to send test event');
    } finally {
      setTesting(null);
    }
  };

  return (
    <div className="space-y-6">
      <p className="text-xs text-gray-500 dark:text-gray-400">
        CPM POSTs signed task events (status changes, finished reviews, created/deleted tasks) to these URLs, for
        every user's tasks. Each request carries <code className="font-mono">X-CPM-Signature: sha256=&lt;HMAC of the body&gt;</code>;
        failed deliveries are retried for about an hour. See docs/SPEC.md §12 for the payloads.
      </p>
      {error && (
        <div className="text-sm text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/40 rounded-lg px-3 py-2">{error}</div>
      )}

      <section>
        <h3 className="text-sm font-medium text-gray-900 dark:text-gray-100 mb-2">Targets</h3>
        {loading ? (
          <p className="text-sm text-gray-500 dark:text-gray-400">Loading…</p>
        ) : targets.length === 0 ? (
          <p className="text-sm text-gray-500 dark:text-gray-400">No webhooks configured.</p>
        ) : (
          <ul className="space-y-2">
            {targets.map(t => {
              const result = testResult[t.id];
              return (
                <li key={t.id} className="border border-gray-200 dark:border-gray-800 rounded-lg px-3 py-2.5 space-y-2">
                  {editingId === t.id ? (
                    <TargetForm draft={editDraft} setDraft={setEditDraft} eventTypes={eventTypes}
                      minSecretLength={minSecretLength} secretHint={t.secretHint} saving={saving}
                      submitLabel="Save" onSubmit={() => handleSaveEdit(t.id)} onCancel={() => setEditingId(null)} />
                  ) : (
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate">{t.name}</span>
                          {!t.enabled && (
                            <span className="text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded bg-gray-200 dark:bg-gray-800 text-gray-600 dark:text-gray-400">Disabled</span>
                          )}
                        </div>
                        <div className="text-xs text-gray-500 dark:text-gray-400 font-mono truncate" title={t.url}>{t.url}</div>
                        <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                          {t.eventTypes ? t.eventTypes.join(', ') : 'all events'}
                          {' · '}
                          {t.workspaces ? `workspaces: ${t.workspaces.join(', ')}` : 'all workspaces'}
                          {' · '}secret …{t.secretHint}
                        </div>
                        <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                          {t.counts.delivered} delivered · {t.counts.pending} pending ·{' '}
                          <span className={t.counts.failed ? 'text-red-600 dark:text-red-400' : ''}>{t.counts.failed} failed</span>
                        </div>
                        {result && (
                          <div className={`text-xs mt-1 ${statusColor(result)}`}>
                            Test: {result.status === 'delivered'
                              ? `delivered (HTTP ${result.lastStatusCode})`
                              : `not delivered — ${result.lastError ?? 'unknown error'}${result.status === 'pending' ? ' (will retry)' : ''}`}
                          </div>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button className={btnCls} disabled={testing === t.id} onClick={() => handleTest(t)}>
                          {testing === t.id ? 'Sending…' : 'Send test'}
                        </button>
                        <button className={btnCls} onClick={() => { setOpenId(openId === t.id ? null : t.id); setRefreshKey(k => k + 1); }}>
                          {openId === t.id ? 'Hide deliveries' : 'Deliveries'}
                        </button>
                        <button className={btnCls} onClick={() => startEdit(t)}>Edit</button>
                        <button className={btnCls} onClick={() => handleToggle(t)}>{t.enabled ? 'Disable' : 'Enable'}</button>
                        <button onClick={() => handleDelete(t)}
                          className="text-xs px-2 py-1 rounded border border-red-300 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40">
                          Remove
                        </button>
                      </div>
                    </div>
                  )}
                  {openId === t.id && editingId !== t.id && <Deliveries targetId={t.id} refreshKey={refreshKey} />}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section>
        <h3 className="text-sm font-medium text-gray-900 dark:text-gray-100 mb-2">Add a webhook</h3>
        <TargetForm draft={draft} setDraft={setDraft} eventTypes={eventTypes} minSecretLength={minSecretLength}
          saving={saving} submitLabel="Add webhook" onSubmit={handleAdd} />
      </section>
    </div>
  );
}
