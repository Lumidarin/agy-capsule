import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { INPUT_PET_CSS, PET_SPRITE_SVG, PET_STATES, SPRITE, buildPetView, createPetImageStore, petSignature, readPetImages } from '../agy-capsule/sidecars/agy_capsule/input_pet.mjs';
import { createPresentation } from '../agy-capsule/sidecars/agy_capsule/ui.mjs';
import { DEFAULT_SETTINGS, normalizeSettings } from '../agy-capsule/sidecars/agy_capsule/settings.mjs';
import { buildRuntimeBundle } from '../agy-capsule/sidecars/agy_capsule/deck_injector.mjs';

const presentation = createPresentation();

test('input pet is off by default and its settings are validated', () => {
  assert.equal(DEFAULT_SETTINGS.inputPet, false);
  assert.equal(DEFAULT_SETTINGS.inputPetPosition, 100);
  assert.equal(DEFAULT_SETTINGS.inputPetPreferSide, false);
  assert.equal(normalizeSettings({ inputPetPosition: -1 }).inputPetPosition, 100);
  assert.equal(normalizeSettings({ inputPetPosition: 'center' }).inputPetPosition, 50);
  const legacy = normalizeSettings({ inputPetPosition: 'side' });
  assert.deepEqual([legacy.inputPetPosition, legacy.inputPetPreferSide], [50, true]);
  const prefs = normalizeSettings({ inputPetPosition: 0, inputPetPreferSide: true, inputPetSize: 180 });
  const view = buildPetView({ prefs, presentation });
  assert.equal(view.position, 0);
  assert.equal(view.preferSide, true);
  assert.equal(view.size, 180);
  assert.notEqual(petSignature(view), petSignature({ ...view, position: 25 }));
  assert.notEqual(petSignature(view), petSignature({ ...view, preferSide: false }));
  const next = normalizeSettings({ inputPet: true, inputPetKind: 'dragon', inputPetSize: 300, inputPetImages: ['done', 'nope', 'idle'] });
  assert.deepEqual([next.inputPet, next.inputPetKind, next.inputPetSize, next.inputPetImages], [true, 'sprite', 64, ['idle', 'done']]);
});

test('pet view labels every mood and keeps images out of sprite mode', () => {
  const images = { idle: { key: 'a', dataUrl: 'data:image/png;base64,AA' } };
  const sprite = buildPetView({ prefs: { ...DEFAULT_SETTINGS, language: 'zh-CN' }, presentation, images });
  assert.equal(sprite.kind, 'sprite');
  assert.deepEqual(sprite.images, {});
  assert.deepEqual(Object.keys(sprite.labels), PET_STATES);
  assert.equal(sprite.labels.done, '完成啦！');
  const custom = buildPetView({ prefs: { ...DEFAULT_SETTINGS, inputPetKind: 'custom' }, presentation, images });
  assert.deepEqual(custom.images, { idle: 'a' });
  assert.notEqual(petSignature(sprite), petSignature(custom));
});

test('Gemini loads five distinct animated WebPs without reading or replacing user images', () => {
  const prefs = normalizeSettings({ inputPet: true, inputPetKind: 'gemini' });
  assert.equal(prefs.inputPetKind, 'gemini');
  const images = readPetImages(prefs.inputPetKind);
  assert.equal(readPetImages('gemini'), images);
  assert.deepEqual(Object.keys(images), PET_STATES);
  for (const state of PET_STATES) {
    const url = images[state].dataUrl;
    assert.match(url, /^data:image\/webp;base64,/);
    const bytes = Buffer.from(url.split(',')[1], 'base64');
    assert.equal(bytes.toString('ascii', 8, 12), 'WEBP');
    assert.ok(bytes.includes('ANIM') && bytes.includes('ANMF'), state);
  }
  const view = buildPetView({ prefs, presentation, images });
  assert.equal(view.kind, 'gemini');
  assert.equal(new Set(Object.values(view.images)).size, PET_STATES.length);
  assert.doesNotMatch(JSON.stringify(view), /base64/);
  assert.notEqual(petSignature(view), petSignature({ ...view, kind: 'custom' }));
  assert.deepEqual(readPetImages('sprite'), {});
  const idle = { key: 'user', dataUrl: 'data:image/png;base64,AA' };
  assert.deepEqual(readPetImages('custom', { read: state => state === 'idle' ? idle : null }), { idle });
});

test('pixel sprite has every mood layer and fits its grid', () => {
  for (const layer of ['open', 'happy', 'shut', 'half', 'mouth', 'frown', 'zz', 'heart', 'spark', 'drop', 'hands']) {
    assert.ok(PET_SPRITE_SVG.includes(`class="${layer}"`), layer);
  }
  assert.ok(SPRITE.edge > 0 && SPRITE.edge < SPRITE.height);
});

test('pet pictures are stored per state and listed back', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pet-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createPetImageStore(dir);
  const gif = 'data:image/gif;base64,' + Buffer.from('GIF89a' + '\0'.repeat(10), 'latin1').toString('base64');
  assert.deepEqual(store.save('running', gif), { ok: true });
  assert.deepEqual(store.save('party', gif), { error: 'state' });
  assert.deepEqual(store.present(), ['running']);
  assert.deepEqual(readdirSync(dir), ['pet-running.gif']);
  store.remove('running');
  assert.deepEqual(store.present(), []);
});

test('runtime bundle carries the input pet', () => {
  const { code } = buildRuntimeBundle(1);
  assert.ok(code.includes('createInputPetRuntime') && code.includes('applyInputPet'));
  assert.match(INPUT_PET_CSS, /:host\{[^}]*z-index:30\b/, 'input pet paints above the chat fade and composer menu');
  assert.doesNotThrow(() => new Function(code));
});
