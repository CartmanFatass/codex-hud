import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// Seed landed evidence directly: the separate pre-land gate can stop a Frame gap from landing.
test('sampled-frame packets require repair and acceptance lists the reported gap', async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'hud-frame-packet-'));
  const priorHome = process.env.HUD_HOME;
  const home = join(tmp, 'hud');
  process.env.HUD_HOME = home;
  t.after(() => {
    if (priorHome === undefined) delete process.env.HUD_HOME;
    else process.env.HUD_HOME = priorHome;
    rmSync(tmp, { recursive: true, force: true });
  });
  const { buildAcceptPacket, buildAssumptionPacket } = await import('../../dist/mcp/workflow-lead.js');
  const job = 'j0000000000000001';
  const dir = join(home, 'jobs', job);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'report.md'), 'Synthetic report.\n- **Frame gap:** C1 swaps the badge and title.\n');

  const path = join(tmp, '01-synthetic.md');
  writeFileSync(path, '**What to build:** Match frame C1 in `docs/design/example/preview.mjs`.\n\n- [ ] Golden test against frame C1\n');
  const item = { ticket: 'sample/01', path, role: 'imp', job, landed: true };
  const queue = { flow: 'q0000000000000001', root: tmp, feature: 'sample', tickets: [item] };
  const accept = buildAcceptPacket(queue, { kind: 'handback', ask: 'Accept?', options: ['finish', 'repair', 'escalate'] });
  assert.match(accept, /## Reported Frame Gaps \(repair if still present\)\n- sample\/01 \| Frame gap: C1 swaps the badge and title\./);

  const assumption = buildAssumptionPacket(queue, item, { job, cwd: tmp }, 'synthetic-head', {
    trigger: 'Synthetic scope assumption', assumed: ['scope: retain the existing title'], blockers: [],
  });
  for (const packet of [accept, assumption]) {
    assert.ok(packet.includes('Match frame C1 in `docs/design/example/preview.mjs`.'));
    assert.match(packet, /tickets that name sampled frames, any remaining mismatch .* requires `Decision: repair`, not continue\/finish with a todo/);
    assert.match(packet, /owner already accepted that difference in writing; cite it in `Reason:`/);
  }
});
