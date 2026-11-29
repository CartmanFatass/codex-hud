import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { currentPreset, plan, readRoster, roleRegistry, switchRevision } from '../../dist/roles/roster.js';
import { controlFacts, editPlaces, editPreset } from '../../dist/roles/role-control.js';
import { readJsonBounded } from '../../dist/utils/atomic-fs.js';

const bundled = resolve('packages/hud-mcp');
const pi = { harness: 'pi', pi_role: 'implementer', split: false };
function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'role-presets-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hud = join(root, 'hud'), cwd = join(root, 'project');
  fs.mkdirSync(cwd);
  const put = (file, value) => { fs.mkdirSync(join(file, '..'), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
  const file = join(hud, 'roles/imp.json');
  const own = { role: 'imp', instructions: 'implementer', can_continue: true, run: [pi], note: 'keep', idle_grace_s: 720 };
  const registry = () => roleRegistry(hud, cwd, { PATH: '' }, undefined, undefined, bundled);
  const role = () => registry().roles().get('imp');
  return { hud, cwd, put, file, own, registry, role };
}

test('presets validate names, duplicates and chain structure', (t) => {
  const f = fixture(t);
  for (const [presets, reason] of [
    [{}, 'bad presets'],
    [[{ name: 'bad name', run: [pi] }], 'bad preset name'],
    [[{ name: 'x'.repeat(33), run: [pi] }], 'bad preset name'],
    [[{ name: 'x', run: [pi] }, { name: 'x', run: [pi] }], 'duplicate preset x'],
    [[{ name: 'x', run: [] }], 'preset x: bad run places'],
  ]) {
    f.put(f.file, { ...f.own, presets });
    assert.deepEqual(f.registry().invalid(), [{ path: f.file, reason }]);
    assert.equal(f.role().source_file, join(bundled, 'roles/imp.json'), 'invalid owner file leaves the shipped role in force');
  }
});

test('a bad place in an unused preset never changes the active chain or uncovers the shipped preset', (t) => {
  const f = fixture(t);
  f.put(f.file, { ...f.own, presets: [{ name: 'default', run: [
    { harness: 'pi', split: 'no' }, null, { harness: 'cli', agent: 'agy', thinking: 1 },
  ] }] });
  const reg = f.registry(), imp = reg.roles().get('imp');
  assert.equal(imp.source_file, f.file);
  assert.deepEqual(imp.run, [pi]);
  const selected = reg.assignment(imp, 0, undefined, undefined, { preset: 'default' });
  assert.deepEqual(selected.run, []);
  assert.equal(selected.reason, 'bad pi fields; bad run places; bad model/thinking/effort');
  const reasons = ['bad pi fields', 'bad run places', 'bad model/thinking/effort'];
  assert.deepEqual(reg.invalid(), reasons.map(reason => ({ path: f.file, reason })));
  const fact = controlFacts(reg, f.hud, 0).roles.find(r => r.role === 'imp');
  assert.equal(fact.places.length, 1);
  assert.equal(fact.editor, undefined, 'a refusal in an unused preset also locks the role');
  assert.deepEqual(fact.refused, reasons.map((reason, index) => ({ index, reason, path: f.file, preset: 'default' })));
});

test('presets merge shipped, owner, registered project by name; omission inherits', (t) => {
  const f = fixture(t);
  f.put(f.file, f.own);
  assert.deepEqual(f.role().presets.map((p) => p.name), ['default', 'hydrogen', 'astra']);
  const override = { name: 'hydrogen', run: [{ ...pi, model: 'owner/model' }] };
  f.put(f.file, { ...f.own, presets: [override, { name: 'mine._-1', run: [pi] }] });
  assert.deepEqual(f.role().presets.map((p) => p.name), ['default', 'hydrogen', 'astra', 'mine._-1']);
  assert.deepEqual(f.role().presets[1], override);
  f.put(join(f.hud, 'projects.json'), { version: 1, projects: [{ root: fs.realpathSync(f.cwd), registered_at: '2026-11-17T00:00:00Z' }] });
  f.put(join(f.cwd, '.hud/roles/imp.json'), { ...f.own, presets: [{ name: 'hydrogen', run: [{ ...pi, model: 'project/model' }] }] });
  assert.equal(f.role().presets[1].run[0].model, 'project/model');
  assert.equal(f.role().presets.length, 4);
  const before = fs.readFileSync(f.file, 'utf8');
  assert.deepEqual(editPlaces(f.hud, f.cwd, { PATH: '' }, { role: 'imp', index: 0, op: 'preset' }), { ok: false, message: 'the project file is in force: o opens it' });
  assert.equal(fs.readFileSync(f.file, 'utf8'), before);
  const projectFile = join(f.cwd, '.hud/roles/imp.json');
  const run = [{ harness: 'cli', agent: 'agy', model: 'project-cli', thinking: 'high' }];
  f.put(projectFile, { ...f.own, active_preset: 'cli', presets: [{ name: 'cli', run }] });
  assert.deepEqual(f.registry().invalid(), []);
  assert.deepEqual(f.role().run, run);
  for (const [place, reason] of [
    [{ ...run[0], args: ['--extra'] }, 'project CLI places take agent, model and thinking only'],
    [{ harness: 'bro', tool: 'jev-ask', provider: 'gemini' }, 'project roles are pi or CLI only'],
  ]) {
    f.put(projectFile, { ...f.own, presets: [{ name: 'invalid', run: [place] }] });
    assert.deepEqual(f.registry().invalid(), [{ path: projectFile, reason }]);
  }
});

test('switch writes a selector, not its run; legacy equality ignores key order but not place order', (t) => {
  const f = fixture(t), preset = { name: 'mine', run: [{ ...pi, model: 'owner/model', lens: false, pi_args: ['--verbose'] }, { ...pi, model: 'synthetic/backup' }] };
  f.put(f.file, { ...f.own, presets: [preset] });
  const edit = (step) => editPlaces(f.hud, f.cwd, { PATH: '' }, { role: 'imp', index: 0, op: 'preset', step });
  assert.deepEqual(edit(-1), { ok: true, index: 0, preset: 'mine' }, 'custom goes back to last');
  const stored = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  assert.deepEqual(stored, { ...f.own, presets: [preset], active_preset: 'mine' });
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  assert.equal(currentPreset(f.role()), 'mine');
  const { preset: _, ...r } = f.role();
  assert.equal(currentPreset({ ...r, run: r.run.map((p) => Object.fromEntries(Object.entries(p).reverse())) }), 'mine');
  assert.equal(currentPreset({ ...r, run: [...r.run].reverse() }), null);
  assert.deepEqual(edit(1), { ok: true, index: 0, preset: 'default' }, 'last wraps to default');
  assert.equal(currentPreset(f.role()), 'default');
  assert.equal(currentPreset({ ...r, run: [{ ...pi, thinking: 'high' }] }), null);
  assert.equal(currentPreset({ run: [pi] }), null);
});

test('layer, legacy/run, selector and refused-slot permutations fold without uncovering another definition', t => {
  const f = fixture(t), shipped = join(f.hud, 'shipped');
  const paths = [join(shipped, 'roles/role.json'), f.file, join(f.cwd, '.hud/roles/role.json')];
  const kinds = ['bundled', 'owner', 'project'];
  f.put(join(f.hud, 'projects.json'), { version: 1, projects: [{ root: f.cwd }] });
  fs.writeFileSync(join(f.cwd, 'pi'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const model = (id) => ({ harness: 'pi', model: `Fixture/${id}` });
  const base = { role: 'imp', instructions: 'implementer', can_continue: true };
  const cases = ['model', 'models', 'provider', 'thinking'].flatMap(flag => [
    [flag, [`--${flag.toUpperCase()}=synthetic`]], [flag, ['--verbose', `--${flag}`, 'synthetic']],
    [flag, ['--verbose', `--${flag.toUpperCase()}`]],
  ]);
  for (const [layer, path] of paths.entries()) for (const legacy of [false, true]) {
    const combinations = [undefined, null, 'desk', 'missing'].flatMap(selector => ['defined', 'hidden', 'inherited'].flatMap(presetMode =>
      cases.map(([flag, pi_args], caseIndex) => ({ selector, presetMode, flag, pi_args, caseIndex }))));
    for (const { selector, presetMode, flag, pi_args, caseIndex } of combinations) {
      const index = caseIndex % 2;
      const bad = { ...model('refused'), split: false, pi_args };
      const run = index ? [model('healthy'), bad] : [bad, model('healthy')];
      const winner = { ...base, ...(legacy ? bad : { run }), active_preset: selector,
        ...(presetMode === 'defined' ? { presets: [{ name: 'desk', run: [bad] }] } : {}),
        ...(presetMode === 'hidden' ? { hidden_presets: ['desk'] } : {}) };
      paths.forEach((file, at) => {
        if (at > layer) fs.rmSync(file, { force: true });
        else f.put(file, at === layer ? winner : { ...base, instructions: 'oracle', run: [model('lower')],
          presets: [{ name: 'desk', run: [model('lower-preset')] }] });
      });
      const snap = readRoster(f.hud, f.cwd, 0, { env: { PATH: f.cwd }, bundled: shipped });
      const role = snap.configured.get('imp'), view = snap.view.get('imp');
      assert.equal(view.selector, selector);
      assert.equal(view.fileChain.sourceFile, path);
      assert.deepEqual(view.fileChain.slots.map(({ kind, origin }) => [kind, origin.layerKind, origin.index]), legacy
        ? [['refused', kinds[layer], 0]]
        : [['refused', 'resolved'][index], ['resolved', 'refused'][index]].map((kind, i) => [kind, kinds[layer], i]));
      assert.match(view.fileChain.slots.find(slot => slot.kind === 'refused').diagnostic, new RegExp(`^--${flag} `));
      const visible = presetMode === 'defined' || presetMode === 'inherited' && layer > 0;
      assert.deepEqual([...view.namedChains.keys()], visible ? ['desk'] : []);
      const picked = selector === 'desk' && visible;
      assert.equal(view.selectedChain, picked ? view.namedChains.get('desk') : view.fileChain);
      assert.equal(view.missingSelector, selector && !picked ? selector : undefined);
      const next = picked ? presetMode === 'defined' ? null : 'Fixture/lower-preset' : legacy ? null : 'Fixture/healthy';
      assert.equal(snap.registry.assignment(role, 0, undefined, snap.context).runs_on?.model ?? null, next);
      assert.equal(view.selectedChain.next === null, next === null);
      if (picked && next) {
        const [slot] = view.selectedChain.slots;
        assert.deepEqual([slot.place.pi_role, slot.model.source], ['architect', paths[layer - 1]]);
      }
    }
  }
});

test('registered-project slot refusal is not a file-level trust refusal', t => {
  const f = fixture(t);
  f.put(f.file, f.own);
  f.put(join(f.hud, 'projects.json'), { version: 1, projects: [{ root: f.cwd }] });
  const project = join(f.cwd, '.hud/roles/imp.json');
  f.put(project, { ...f.own, run: [{ ...pi, model: false }] });
  let roster = readRoster(f.hud, f.cwd, 0, { bundled, env: { PATH: f.cwd } });
  assert.deepEqual([roster.configured.get('imp').source_file, roster.view.get('imp').selectedChain.slots[0].kind,
    roster.view.get('imp').selectedChain.next], [project, 'refused', null]);
  f.put(project, { ...f.own, run: [{ harness: 'cli', agent: 'agy', args: ['--unapproved'] }] });
  roster = readRoster(f.hud, f.cwd, 0, { bundled, env: { PATH: f.cwd } });
  assert.equal(roster.configured.get('imp').source_file, f.file);
  assert.deepEqual(roster.invalid, [{ path: project, reason: 'project CLI places take agent, model and thinking only' }]);
});

test('one bounded read and one base resolution feed both council views and Roles', t => {
  const f = fixture(t), shipped = join(f.hud, 'shipped'), now = Date.parse('2026-11-29T00:00:00Z');
  const source = join(shipped, 'roles/council.json'), owner = join(f.hud, 'roles/council.json');
  const p = (model) => ({ harness: 'pi', ...(model && { model }) });
  f.put(source, { role: 'council', members: ['first', 'second'], synthesizer: 'second', instructions: 'oracle',
    presets: [{ name: 'first', run: [{ ...p('unused'), pi_args: ['--models'] }] }, { name: 'second', run: [p('Lab/Two')] }] });
  f.put(owner, { role: 'council', active_preset: 'first', run: [p('Lab/File'), { harness: 'pi', pi_role: 'general' }], presets: [
    { name: 'first', run: [{ ...p(), pi_args: ['--model'] }, p('Lab/One')] },
  ] });
  f.put(join(f.hud, 'projects.json'), { version: 1, projects: [{ root: f.cwd }] });
  f.put(join(f.cwd, '.hud/project.json'), { roles: ['council'] });
  f.put(join(f.hud, 'harnesses.json'), { disabled: [] });
  f.put(join(f.hud, 'hud-settings.json'), { poolModels: { 'lab/*': 'lab' } });
  f.put(join(f.hud, 'display/model-lists.json'), { version: 1, fetchedAt: now, pi: ['lab/One'] });
  const settings = join(f.hud, 'pi-settings');
  f.put(join(settings, 'settings.json'), { defaultProvider: 'Lab', defaultModel: 'One' });
  f.put(join(f.hud, 'exhausted.json'), { version: 1, places: {} });
  fs.writeFileSync(join(f.cwd, 'pi'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const reads = [], lists = [], counts = { parse: new Map(), resolve: new Map() };
  const snap = readRoster(f.hud, f.cwd, now, { bundled: shipped, env: { PATH: f.cwd, PI_CODING_AGENT_DIR: settings },
    list: file => { lists.push(file); return fs.existsSync(file) ? fs.readdirSync(file) : []; },
    readJson: file => { reads.push([file, 'role']); return JSON.parse(fs.readFileSync(file, 'utf8')); },
    readBounded: (file, limit) => { reads.push([file, limit]); return readJsonBounded(file, limit); },
    slot: (stage, origin) => counts[stage].set(origin.slotId, (counts[stage].get(origin.slotId) ?? 0) + 1),
  });
  const view = snap.view.get('council'), role = snap.configured.get('council');
  assert.equal(view.selectedChain, view.members[0]);
  assert.equal(view.synthesizer, view.members[1]);
  assert.notEqual(view.fileChain, view.selectedChain);
  assert.deepEqual(view.members.map(c => [c.sourceFile, c.next?.index]), [[owner, 1], [source, 0]]);
  assert.deepEqual(view.members.map(c => c.slots.at(-1).place.pi_role), ['architect', 'architect']);
  assert.deepEqual(view.members.map(c => c.slots.at(-1).poolKey), ['lab', 'lab']);
  for (const preset of [undefined, 'first', 'second', null]) snap.registry.assignment(role, now, undefined, snap.context,
    preset === undefined ? undefined : { preset });
  assert.equal(snap.registry.routing(), snap.context, 'dispatch projections share the same pinned evidence');
  const facts = controlFacts(snap.registry, f.hud, now, snap).roles[0];
  assert.deepEqual(facts.refused.map(p => [p.path, p.preset, p.index]), [[owner, 'first', 0]]);
  assert.equal(facts.editor, undefined);
  assert.equal(facts.places[0].model, 'Lab/One');
  assert.equal(facts.fileChain[0].model, 'Lab/File');
  assert.equal(snap.registry.invalid().length, 2);
  assert.equal(snap.registry.invalidRole('council').path, owner);
  assert.equal(new Set(reads.map(([path]) => path)).size, reads.length);
  assert.equal(new Set(lists).size, lists.length);
  assert.deepEqual(reads.find(([path]) => path.endsWith('model-lists.json'))?.[1], 1024 * 1024);
  assert.ok(reads.some(([path]) => path === join(settings, 'settings.json')));
  assert.equal(view.fileChain.slots[1].identity.kind, 'pi-native');
  assert.deepEqual([...counts.parse.values()], Array(6).fill(1));
  assert.deepEqual([...counts.resolve.values()], Array(5).fill(1));
  assert.equal(counts.resolve.has(JSON.stringify([source, 'first', 0])), false, 'shadowed refusal does not enter a view');
});

const stored = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const edit = (f, change) => editPreset(f.hud, f.cwd, { PATH: '' }, { role: 'imp', ...change }, bundled);

test('legacy file chain, explicit Custom, duplicate saved chains and missing selectors keep their own identities', (t) => {
  const f = fixture(t), now = Date.parse('2026-11-20T09:00:00Z');
  const exe = join(f.cwd, 'pi');
  fs.writeFileSync(exe, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const run = [{ ...pi, model: 'synthetic/file' }];
  const file = { ...f.own, run, presets: [{ name: 'same-a', run }, { name: 'same-b', run }] };
  f.put(f.file, file);
  const assign = () => {
    const registry = roleRegistry(f.hud, f.cwd, { PATH: f.cwd }, undefined, undefined, bundled);
    return registry.assignment(registry.roles().get('imp'), now);
  };
  assert.deepEqual([assign().preset, assign().runs_on], ['same-a', run[0]]);
  assert.deepEqual(stored(f.file), file, 'read-only legacy evaluation');
  assert.equal(edit(f, { op: 'select', name: 'same-b' }).ok, true);
  assert.deepEqual([assign().preset, assign().runs_on], ['same-b', run[0]]);
  assert.equal(edit(f, { op: 'select', name: null }).ok, true);
  assert.deepEqual([assign().preset, assign().runs_on], [null, run[0]]);
  f.put(f.file, { ...file, active_preset: 'retired' });
  assert.deepEqual([assign().preset, assign().preset_missing, assign().runs_on], [null, 'retired', run[0]]);
  assert.equal(stored(f.file).active_preset, 'retired');
  for (const [values, reason] of [[{ active_preset: {} }, 'bad active_preset'],
    [{ hidden_presets: ['dupe', 'dupe'] }, 'bad hidden_presets'], [{ hidden_presets: ['space here'] }, 'bad hidden_presets']]) {
    f.put(f.file, { ...file, ...values });
    assert.deepEqual(f.registry().invalid(), [{ path: f.file, reason }]);
  }
});

test('rename and delete inherited presets persist on the actual owner path; project can reintroduce a hidden name', (t) => {
  const f = fixture(t), owner = join(f.hud, 'roles/renamed-filename.json');
  const shipped = join(bundled, 'roles/imp.json'), shippedBefore = fs.readFileSync(shipped, 'utf8');
  const local = { name: 'local', run: [{ ...pi, pi_args: ['--verbose'], advanced: { keep: true } }] };
  f.put(owner, { ...f.own, presets: [local], active_preset: 'hydrogen' });
  const registry = f.registry(), imported = registry.roles().get('imp');
  assert.equal(imported.run[0].model, 'gemini-4-hydrogen-high');
  assert.equal(registry.assignment(imported).model_source, shipped);
  assert.equal(edit(f, { op: 'rename', name: 'local' }).message, 'preset name already exists');
  assert.equal(edit(f, { op: 'rename', name: 'night._-1' }).ok, true);
  assert.equal(f.role().preset, 'night._-1');
  assert.deepEqual(f.role().presets.map((p) => p.name), ['default', 'astra', 'local', 'night._-1']);
  assert.deepEqual(stored(owner).presets[0], local);
  assert.deepEqual(stored(owner).hidden_presets, ['hydrogen']);
  assert.deepEqual(stored(owner).run, f.own.run);
  assert.equal(fs.statSync(owner).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(edit(f, { op: 'select', name: 'default' }).ok, true);
  assert.equal(edit(f, { op: 'delete' }).ok, true);
  const after = f.role();
  assert.deepEqual([after.preset, after.run, after.presets.map((p) => p.name)], [null, f.own.run, ['astra', 'local', 'night._-1']]);
  assert.deepEqual(stored(owner).hidden_presets, ['hydrogen', 'default']);
  assert.equal(fs.readFileSync(shipped, 'utf8'), shippedBefore);
  assert.equal(edit(f, { op: 'select', name: 'night._-1' }).ok, true);
  assert.equal(edit(f, { op: 'delete' }).ok, true);
  assert.deepEqual(stored(owner).hidden_presets, ['hydrogen', 'default'], 'a local-only name needs no hide');

  f.put(join(f.hud, 'projects.json'), { version: 1, projects: [{ root: fs.realpathSync(f.cwd) }] });
  const project = join(f.cwd, '.hud/roles/imp.json'), run = [{ ...pi, model: 'synthetic/project' }];
  f.put(project, { ...f.own, run, presets: [{ name: 'hydrogen', run }] });
  assert.deepEqual(f.role().presets.map((p) => p.name), ['astra', 'local', 'hydrogen']);
  assert.deepEqual([f.role().preset, f.role().run], ['hydrogen', run], 'the project infers its own selector, not the owner null');
  assert.equal(edit(f, { op: 'select', name: null }).message, 'the project file is in force: o opens it');
});

test('cycling one already active preset does not rewrite the role file', (t) => {
  const f = fixture(t), chain = [{ ...pi, model: 'synthetic/one' }];
  const hidden_presets = f.role().presets.map((p) => p.name);
  f.put(f.file, { ...f.own, run: chain, hidden_presets, presets: [{ name: 'one', run: chain }] });
  const text = fs.readFileSync(f.file, 'utf8'), inode = fs.statSync(f.file).ino;
  for (const step of [1, -1]) assert.deepEqual(editPlaces(f.hud, f.cwd, { PATH: '' }, { role: 'imp', index: 0, op: 'preset', step }), { ok: true, index: 0 });
  assert.equal(fs.readFileSync(f.file, 'utf8'), text);
  assert.equal(fs.statSync(f.file).ino, inode);
});

test('create and whole-chain saves only materialize the changed named chain and preserve raw options', (t) => {
  const f = fixture(t), { presets: _, ...shipped } = stored(join(bundled, 'roles/imp.json'));
  assert.equal(edit(f, { op: 'select', name: 'hydrogen' }).ok, true);
  assert.deepEqual(stored(f.file), { ...shipped, active_preset: 'hydrogen' });
  const authored = { name: 'own', run: [{ harness: 'pi', pi_args: ['--verbose'], vendor_meta: { nested: true } }] };
  f.put(f.file, { ...f.own, presets: [authored], active_preset: 'own' });
  const evidence = () => {
    const { registry, context, configured, view } = readRoster(f.hud, f.cwd, 0, { bundled, env: { PATH: '' } });
    const role = configured.get('imp'), { fileChain, namedChains } = view.get('imp');
    assert.equal('editableRun' in registry, false);
    assert.doesNotMatch(JSON.stringify([role, fileChain, [...namedChains], registry.draftRun(role, context)]), /vendor_meta/);
    return { revision: registry.revision(role), switches: switchRevision(context.disabled) };
  };
  const opened = evidence();
  assert.equal(edit(f, { ...opened, op: 'draft', name: 'copy', slots: [{ index: 0 }] }).ok, true);
  assert.deepEqual(stored(f.file).presets, [authored, { ...authored, name: 'copy' }]);
  assert.equal(edit(f, { ...opened, op: 'delete' }).message, 'Role changed on disk; reopen the action');
  assert.equal(edit(f, { ...evidence(), op: 'draft', slots: [{ index: 0, fields: { model: 'synthetic/new' } }] }).ok, true);
  assert.deepEqual(stored(f.file), { ...f.own, active_preset: 'copy',
    presets: [authored, { name: 'copy', run: [{ ...authored.run[0], model: 'synthetic/new' }] }] });
  const reread = f.registry(), configured = reread.roles().get('imp'), assigned = reread.assignment(configured, 0);
  assert.deepEqual([assigned.preset, assigned.model, assigned.thinking, assigned.places[0].key, assigned.run[0].pi_args],
    ['copy', 'synthetic/new', 'high', 'pi:synthetic/new', ['--verbose']]);
  assert.deepEqual(configured.presets.find(p => p.name === 'own').run, [{ ...pi, pi_args: ['--verbose'] }]);
});

const editClock = Date.parse('2026-11-29T12:00:00Z');
const readEdit = (f, role = 'imp', root = bundled) => {
  const snapshot = readRoster(f.hud, f.cwd, editClock, { bundled: root, env: { PATH: f.cwd } });
  const configured = snapshot.configured.get(role);
  const view = snapshot.view.get(role);
  const save = (change, revision = snapshot.registry.revision(configured), templates = []) =>
    snapshot.registry.saveRoleEdit(configured, revision, change, editClock,
      change.op === 'draft' ? switchRevision(snapshot.context.disabled) : undefined, () => templates);
  const saveOffers = (templates, name) => save({ op: 'draft', name, slots: templates.map(record =>
    snapshot.registry.draftTarget(configured, snapshot.context, record).intent) }, undefined, templates);
  return { ...view, configured, save, saveOffers, semanticView: () => snapshot.semanticView(configured),
    dispatch: () => plan({ registry: snapshot.registry, role: configured, now: editClock, context: snapshot.context }, { args: {} }) };
};
const launch = ({ origin, model, thinking, ...slot }) => ({ ...slot, model: model.value, thinking: thinking.value });

for (const legacy of [false, true]) test(`model set/clear round-trips a ${legacy ? 'legacy' : 'run'} file without freezing its implicit profile`, t => {
  const f = fixture(t), { run: _, ...meta } = f.own;
  const raw = { harness: 'pi', split: false, lens: false, mcp: true, tps: false, ui_ext: true, skills: ['synthetic.md'],
    pi_args: ['--verbose', '--no-session-preview'], hint: { keep: 'synthetic' } };
  const owner = { ...meta, ...(legacy ? raw : { run: [raw] }) };
  fs.writeFileSync(join(f.cwd, 'pi'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  f.put(f.file, owner);
  const before = readEdit(f);
  const other = [...before.namedChains].map(([name, chain]) => [name, chain.slots.map(launch)]);
  const picked = 'Lab/Local/Nested:High';
  before.save({ op: 'model', index: 0, model: picked });
  const set = readEdit(f), slot = set.fileChain.slots[0];
  const { hint, ...flags } = raw;
  assert.deepEqual(slot.place, { ...flags, pi_role: 'implementer', model: picked });
  assert.deepEqual([slot.model.value, slot.thinking.value, slot.provider, slot.key, slot.switch_ids],
    [picked, 'high', 'Lab', 'pi:lab/Local/Nested:High', ['pi', 'pi:lab']]);
  assert.equal(set.selectedChain, set.fileChain);
  assert.equal(set.fileChain.next.index, 0);
  const attempt = set.dispatch().candidates[0].prepared;
  assert.deepEqual([attempt.place.model, attempt.place.pi_role, attempt.key], [picked, 'implementer', slot.key]);
  assert.deepEqual([...set.namedChains].map(([name, chain]) => [name, chain.slots.map(launch)]), other);
  assert.deepEqual(stored(f.file), { ...owner, ...(legacy ? { model: picked } : { run: [{ ...raw, model: picked }] }) });
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  set.save({ op: 'model', index: 0 });
  assert.deepEqual(readEdit(f).fileChain.slots.map(launch), before.fileChain.slots.map(launch));
  assert.deepEqual(stored(f.file), owner);
  f.put(f.file, { ...owner, instructions: 'reviewer' });
  const manual = readEdit(f).fileChain.slots[0];
  assert.deepEqual([manual.place.pi_role, manual.thinking.value], ['reviewer', 'xhigh']);
});

for (const instructions of ['reviewer', 'synthetic-custom']) test(`inherited model edits preserve the defining profile across ${instructions} instructions`, t => {
  const f = fixture(t), root = join(f.cwd, 'shipped'), base = join(root, 'roles/imp.json');
  const raw = { harness: 'pi', model: 'Lab/Old', pi_args: ['--verbose'], lens: false, skills: [], extension: 42 };
  const local = { name: 'keep', run: [pi] }, inherited = { name: 'lower', run: [raw, pi], note: 'keep' };
  f.put(base, { role: 'imp', can_continue: true, instructions: 'oracle', run: [pi], presets: [inherited] });
  const initial = { ...f.own, instructions, active_preset: 'lower', presets: [local] };
  f.put(f.file, initial);
  const bytes = fs.readFileSync(base);
  const before = readEdit(f, 'imp', root);
  before.save({ op: 'model', index: 0 });
  const after = readEdit(f, 'imp', root), slot = after.selectedChain.slots[0];
  assert.equal(after.selectedChain, after.namedChains.get('lower'));
  assert.deepEqual(slot.place, { harness: 'pi', pi_role: 'architect', split: false, pi_args: ['--verbose'], lens: false, skills: [] });
  assert.deepEqual([slot.model.value, slot.model.source, slot.thinking.value, slot.key],
    ['openai/gpt-6.2-astra', 'pi_role:architect', 'high', 'pi:openai/gpt-6.2-astra']);
  assert.deepEqual(after.selectedChain.slots.slice(1).map(launch), before.selectedChain.slots.slice(1).map(launch));
  assert.deepEqual(after.fileChain.slots.map(launch), before.fileChain.slots.map(launch));
  const { model: _, ...inherit } = raw;
  assert.deepEqual(stored(f.file), { ...initial, presets: [local, { ...inherited, run: [{ ...inherit, pi_role: 'architect' }, pi] }] });
  assert.deepEqual(fs.readFileSync(base), bytes);
});

test('a healthy partial council model save validates inherited metadata and keeps its display selector absent', t => {
  const f = fixture(t), root = join(f.cwd, 'shipped'), base = join(root, 'roles/council.json');
  const file = join(f.hud, 'roles/council.json'), first = { name: 'a', run: [{ harness: 'pi', model: 'Lab/Old' }], note: 'keep' };
  f.put(base, { role: 'council', instructions: 'oracle', members: ['a', 'b'], synthesizer: 'main',
    presets: [first, { name: 'b', run: [pi] }] });
  const partial = { role: 'council', presets: [first], ext: 'owner' };
  f.put(file, partial);
  f.put(join(f.hud, 'role-switches.json'), { council: true });
  const before = readEdit(f, 'council', root);
  before.save({ op: 'model', index: 0, model: 'Lab/New' });
  const after = readEdit(f, 'council', root), slot = after.selectedChain.slots[0];
  assert.deepEqual([after.displayPreset, after.selector, after.configured.members, after.synthesizer], ['a', undefined, ['a', 'b'], 'main']);
  assert.deepEqual([slot.place.pi_role, slot.model.value, slot.key], ['architect', 'Lab/New', 'pi:lab/New']);
  assert.deepEqual(after.members[1].slots.map(launch), before.members[1].slots.map(launch));
  assert.deepEqual(stored(file), { ...partial, presets: [{ ...first, run: [{ ...first.run[0], model: 'Lab/New' }] }] });
});

test('mixed-harness reorder reads back the same slots and only selects an eligible next place', t => {
  const f = fixture(t), run = [{ ...pi, model: 'Lab/Keep', pi_args: [], skills: ['synthetic.md'], note: 'first' },
    { harness: 'cli', agent: 'agy', model: 'synthetic', thinking: 'minimal', args: ['--verbose'], note: 'second' },
    { harness: 'bro', tool: 'jev-ask', provider: 'gemini', model: 'synthetic', effort: 'high', note: 'third' }];
  f.put(f.file, { ...f.own, run });
  f.put(join(f.hud, 'harnesses.json'), { disabled: ['pi:lab'], agy: { state_trust: 'turn' } });
  for (const command of ['pi', 'herdr', 'agy', 'jev-ask']) fs.writeFileSync(join(f.cwd, command), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const before = readEdit(f), order = [2, 0, 1];
  before.save({ op: 'draft', slots: order.map(index => ({ index })) });
  const after = readEdit(f);
  assert.deepEqual(after.fileChain.slots.map(launch), order.map(i => launch(before.fileChain.slots[i])));
  assert.deepEqual(stored(f.file), { ...f.own, run: order.map(i => run[i]) });
  assert.equal(after.fileChain.next.index, 0);
  assert.equal(after.dispatch().candidates[0].prepared.key, 'bro:jev-ask:gemini:synthetic');
});

const lower = { name: 'lower', note: { layer: 'shipped' }, run: [
  { harness: 'pi', model: 'Lab/Lower', skills: [], lens: false, split: true, pi_args: ['--verbose'], extra: 'carry' },
] };
const local = { name: 'local', note: { layer: 'owner' }, run: [{ harness: 'pi', model: 'Lab/Local', thinking: 'minimal', extra: 1 }] };
const keep = { name: 'keep', run: [{ harness: 'pi', model: 'Lab/Keep' }] };
const legacy = { role: 'imp', can_continue: true, ...lower.run[0], pi_role: 'architect', extra: 'legacy', idle_grace_s: 321 };
const run = [{ harness: 'pi', model: 'Lab/One', ui_ext: false, skills: [], note: 1 },
  { harness: 'pi', model: 'Lab/Two', thinking: 'xhigh', split: true, pi_args: ['--no-session-preview'], note: 2 }];
const replacement = [{ harness: 'cli', agent: 'agy', model: 'synthetic', args: ['--verbose'], note: 'new' },
  { harness: 'bro', tool: 'jev-flow', provider: 'gemini', kind: 'video', effort: 'high', note: 'fallback' }];
const moved = { ...lower, run: [{ ...lower.run[0], pi_role: 'architect' }] };

for (const [label, initial, command, expected, selected] of [
  ['replace a legacy single with a whole run', () => legacy, before => before.saveOffers(replacement),
    () => ({ role: 'imp', can_continue: true, extra: 'legacy', idle_grace_s: 321, instructions: 'oracle', run: replacement }), null],
  ['reorder a file run', owner => ({ ...owner, run }), { op: 'draft', slots: [{ index: 1 }, { index: 0 }] },
    owner => ({ ...owner, run: [...run].reverse() }), null],
  ['rename an inherited chain', owner => ({ ...owner, active_preset: 'lower' }), { op: 'rename', name: 'renamed' },
    owner => ({ ...owner, active_preset: 'renamed', hidden_presets: ['lower'], presets: [local, { ...moved, name: 'renamed' }] }), 'renamed'],
  ['create from an empty draft', owner => owner, before => before.saveOffers(replacement, 'new'),
    owner => ({ ...owner, active_preset: 'new', presets: [local, { name: 'new', run: replacement }] }), 'new'],
  ['copy an inherited chain', owner => ({ ...owner, active_preset: 'lower' }),
    { op: 'draft', name: 'copy', slots: [{ index: 0 }] },
    owner => ({ ...owner, active_preset: 'copy', presets: [local, { ...moved, name: 'copy' }] }), 'copy'],
  ['select without replacing the file run', owner => owner, { op: 'select', name: 'local' },
    owner => ({ ...owner, active_preset: 'local' }), 'local'],
  ['select Custom (explicit null)', owner => ({ ...owner, active_preset: 'lower' }), { op: 'select', name: null },
    owner => ({ ...owner, active_preset: null }), null],
  ['delete a local chain', owner => ({ ...owner, active_preset: 'local' }), { op: 'delete' },
    owner => ({ ...owner, active_preset: null, presets: [] }), null],
  ['hide an inherited chain', owner => ({ ...owner, active_preset: 'lower' }), { op: 'delete' },
    owner => ({ ...owner, active_preset: null, hidden_presets: ['lower'] }), null],
  ['materialize the first owner override', null, { op: 'select', name: 'lower' },
    (_owner, base) => ({ ...base, presets: undefined, active_preset: 'lower' }), 'lower'],
]) test(`${label}: saved semantic view equals the draft`, t => {
  const f = fixture(t), root = join(f.cwd, 'shipped'), shipped = join(root, 'roles/imp.json');
  const base = { ...f.own, instructions: 'oracle', presets: [lower, keep], extension: { preserve: [1] } };
  const owner = { ...f.own, presets: [local], hidden_presets: [], extension: { preserve: [2] } };
  const target = initial ? join(f.hud, 'roles/owner-imp.json') : f.file;
  if (initial) f.put(target, initial(owner));
  const other = [
    [shipped, base],
    [join(f.hud, 'roles/reviewer.json'), { ...f.own, role: 'reviewer' }],
    [join(f.hud, 'harnesses.json'), { disabled: ['pi:off'], agy: { state_trust: 'turn' }, extension: 'unchanged' }],
    [join(f.hud, 'projects.json'), { version: 1, projects: [{ root: f.cwd }] }],
    [join(f.cwd, '.hud/project.json'), { roles: ['imp', 'reviewer'] }],
    [join(f.cwd, '.hud/roles/reviewer.json'), { ...f.own, role: 'reviewer' }],
  ].map(([path, value]) => { f.put(path, value); return [path, fs.readFileSync(path)]; });
  for (const bin of ['pi', 'agy', 'herdr', 'jev-flow']) fs.writeFileSync(join(f.cwd, bin), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const before = readEdit(f, 'imp', root);
  const draft = typeof command === 'function' ? command(before) : before.save(command);
  const after = readEdit(f, 'imp', root), actual = after.semanticView();
  assert.deepEqual(actual, draft.semanticView);
  assert.equal(actual.selected, selected);
  assert.deepEqual(after.namedChains.get('keep'), before.namedChains.get('keep'));
  assert.equal(after.configured.source_file, target);
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.deepEqual(stored(target), JSON.parse(JSON.stringify(expected(owner, base))));
  for (const [path, bytes] of other) assert.deepEqual(fs.readFileSync(path), bytes);
});

test('stale revisions, newly off targets and mismatched serialized drafts write nothing', t => {
  const f = fixture(t);
  f.put(f.file, f.own);
  const before = readEdit(f), inode = fs.statSync(f.file).ino, bytes = fs.readFileSync(f.file);
  f.put(join(f.hud, 'harnesses.json'), { disabled: ['pi:lab'] });
  assert.throws(() => before.save({ op: 'model', index: 0, model: 'Lab/Off' }), /Off targets/);
  assert.throws(() => before.save({ op: 'model', index: 0, model: 'Live/One' }, 'stale'), /changed on disk/);
  const run = [{ ...pi, model: 'Live/One', toJSON: () => ({ ...pi, model: 'Live/Two' }) }];
  assert.throws(() => readEdit(f).saveOffers(run), /differ from the draft/);
  for (const op of ['run', 'create']) {
    assert.match(edit(f, { op, name: 'forged', run }).reason, /Unsupported role edit/);
    assert.throws(() => before.save({ op, name: 'forged', run }), /Unsupported role edit/);
  }
  assert.equal(fs.statSync(f.file).ino, inode);
  assert.deepEqual(fs.readFileSync(f.file), bytes);
  f.put(f.file, { ...f.own, note: 'edited externally' });
  const external = fs.readFileSync(f.file);
  assert.throws(() => before.save({ op: 'model', index: 0, model: 'Live/One' }), /changed on disk/);
  assert.throws(() => before.save({ op: 'model', index: 0 }), /changed on disk/);
  assert.deepEqual(fs.readFileSync(f.file), external);
});
