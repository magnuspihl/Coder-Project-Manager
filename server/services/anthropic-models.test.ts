import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FALLBACK_ANTHROPIC } from './anthropic-models.js';

const ids = FALLBACK_ANTHROPIC.map(m => m.id);

test('offers the December 2026 Claude models: Opus 5.6, Sonnet 5.6, Fable 5.2 and Haiku 5.5', () => {
  for (const id of ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-fable-5-2', 'claude-haiku-5-5']) {
    assert.ok(ids.includes(id), `expected ${id} in the model list`);
  }
});

test('lists Claude Opus 5.6 first so it is the top choice in the model dropdown', () => {
  assert.equal(FALLBACK_ANTHROPIC[0].id, 'claude-opus-5-6');
  assert.equal(FALLBACK_ANTHROPIC[0].display_name, 'Claude Opus 5.6');
});

test('still offers earlier models such as Opus 5.5 and Sonnet 5.5', () => {
  assert.ok(ids.includes('claude-opus-5-5'));
  assert.ok(ids.includes('claude-sonnet-5-5'));
});

test('no longer offers the retired Claude Sonnet 4.5', () => {
  assert.ok(!ids.some(id => id.startsWith('claude-sonnet-4-5')));
});

test('every model appears once and is labelled as an Anthropic model', () => {
  assert.equal(new Set(ids).size, ids.length);
  for (const m of FALLBACK_ANTHROPIC) {
    assert.equal(m.provider, 'anthropic');
    assert.match(m.display_name, /^Claude /);
  }
});
