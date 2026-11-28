import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeObjectiveDoc, encodeObjectiveDoc, OBJECTIVE_BYTES } from '../../dist/collectors/objectives.js';

const at = '2024-02-29T03:02:01.000Z';
const objective = { id: 'study', title: 'Study 样本', state: 'active', next: { text: 'Compare', written_at: at },
  result: { text: 'One reading' }, evidence: ['doc.md', 'a1b2c3d'], features: ['study', 'future'], declared_at: at };
const request = { id: 'r3', text: 'Choose one.\nKeep the example.', objective: 'study', work_waits: false,
  waits_on: ['future/01', 'study/110'], opened_at: '2024-02-29' };
const doc = { version: 1, stance: 'maintenance', priority: 'low', last_request_no: 9, objectives: [objective], requests: [request] };
const reorder = obj => Object.fromEntries(Object.entries(obj).reverse());

test('Objective v1 round trips in schema order and preserves imported precision', () => {
  const canonical = JSON.stringify(doc, null, 2) + '\n';
  const shuffled = reorder({ ...doc, requests: [reorder(request)], objectives: [reorder({ ...objective, next: reorder(objective.next) })] });
  assert.equal(encodeObjectiveDoc(shuffled), canonical);
  assert.equal(encodeObjectiveDoc(decodeObjectiveDoc(Buffer.from(JSON.stringify(shuffled)))), canonical);
  assert.deepEqual(JSON.parse(canonical), doc);
});

test('Objective v1 rejects unknown keys and versions, invalid types, duplicate IDs, broken refs and bad dates', () => {
  for (const bad of [
    null, [], { ...doc, version: 2 }, { ...doc, extra: true }, { ...doc, stance: 'done' }, { ...doc, priority: null },
    { ...doc, objectives: {} }, { ...doc, requests: false }, { ...doc, last_request_no: -1 },
    { ...doc, last_request_no: 2 }, { ...doc, last_request_no: 9.1 }, { ...doc, last_request_no: 2 ** 53 },
    { ...doc, objectives: [objective, objective] }, { ...doc, requests: [request, request] },
    ...[{ id: 'Bad' }, { title: '' }, { state: 'blocked' }, { features: 'study' }, { features: ['../escape'] },
      { evidence: [false] }, { next: 'Compare' }, { next: { text: 'Good', note: 'Extra' } }, { result: { text: '' } },
      { declared_at: '2024-02-30T00:00:00.000Z' }, { declared_at: '2024-02-29T00:00:00Z' }, { declared_at: '2024-02-29' },
      { next: { text: '\uD800' } }, { opened_at: at }].map(patch => ({ ...doc, objectives: [{ ...objective, ...patch }] })),
    ...[{ id: 'R3' }, { id: 'r10' }, { id: 'r9007199254740992' }, { text: null }, { objective: 'unknown' },
      { work_waits: 1 }, { waits_on: ['study/1'] }, { waits_on: ['study/00'] }, { opened_at: '2023-02-29' },
      { opened_at: '2024-02-29T00:00:00.000+00:00' }, { by: {} }].map(patch => ({ ...doc, requests: [{ ...request, ...patch }] })),
  ]) {
    assert.throws(() => encodeObjectiveDoc(bad), /Invalid Objective document/);
    assert.throws(() => decodeObjectiveDoc(Buffer.from(JSON.stringify(bad))), /Invalid Objective document/);
  }
});

test('Objective v1 cap uses encoded byte length on both sides', () => {
  const sample = JSON.parse(JSON.stringify(doc));
  const remaining = OBJECTIVE_BYTES - Buffer.byteLength(encodeObjectiveDoc(sample));
  sample.requests[0].text += '字'.repeat(Math.floor(remaining / 3)) + 'x'.repeat(remaining % 3);
  const exact = encodeObjectiveDoc(sample);
  assert.equal(Buffer.byteLength(exact), 65536);
  assert.equal(encodeObjectiveDoc(decodeObjectiveDoc(Buffer.from(exact))), exact);
  sample.requests[0].text += 'x';
  assert.throws(() => encodeObjectiveDoc(sample), /64 KiB/);
  assert.throws(() => decodeObjectiveDoc(Buffer.from(exact + ' ')), /64 KiB/);
  assert.throws(() => decodeObjectiveDoc(Buffer.concat([Buffer.from('{"x":"'), Buffer.from([0xff]), Buffer.from('"}')])));
});
