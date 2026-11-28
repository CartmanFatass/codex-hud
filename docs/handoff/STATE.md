# State of the universal-hud effort (2026-11-28)

Milestone: pivot M1–M3 accepted (M3: manage outcomes across projects); 0.2.0 is the baseline; the spec implies no M4

[Archived slice rows](archive/STATE-slices-2026-11-22.md); current progress lives in the tickets and land records.

Older handoffs: [2026-11-03 to 11-14](archive/STATE-2026-11-03-to-11-14.md), [2026-11-18](archive/STATE-2026-11-18-now.md). Other history: [documentation archive](../archive/).

## Now

- 2026-11-28 (owner asked for advice on the mature project; decisions in this session): Objective `land-flow`:
  gate step 3 went from a 129 s median (11-23, 143 test files) to 334 s (11-28, 194 files) with 49 rerun-pass flakes
  in two days; `frontier-imp` jd7bfd58249fc8363 finds the root cause and fixes it (brief
  `tmp/tasks/GATE-ROOT/brief.md`; land it when settled). Run q1e2ded9961b7dc8f covers land-lock/01-03 (ticket commit
  reports deferred during a land; `land.neutral` paths skip a re-gate; `main-checkout` held only while publishing,
  03 has main review). 01 and 02 landed (1570cb93, 57a441fa); `land.neutral` covers spec, decisions-log,
  delegation, `docs/handoff/` and `docs/reviews/`. Any other main commit during a gate still re-runs it.
- Objective `records`: Objectives and owner requests move to one typed `.hud/objectives.json` per project with
  derived progress and a per-field stale mark (owner 2026-11-28; worker reports stay Markdown). Design:
  `docs/design/record-store/README.md` (oracle j8103926f6e85e80e). Tickets record-store/01-07: 01 first; 02 also
  waits on land-lock/03; 06 lands in toktrack; 05 has main review. 07 is needs-info until the owner approves the two
  removals (hand-editable `.hud/objectives.md`; the STATE Waiting section as the home of requests) and the spec
  sentences in the design §6, and main has migrated each registered project one at a time (preview, then apply).
  Before migrating MyHUD, move the explanatory prose under "Waiting for the owner" to another section.
- Objective `standalone` (owner 2026-11-28): publish as its own repository `CartmanFatass/crewhud`, own MIT licence
  (`Copyright (c) 2026 crewhud contributors`), no statement of descent from codex-hud. standalone/01 (code,
  commands `hud-codex`/`hud-fonts`, packaging, LICENSE) and 02 (documents) wait on land-lock/03; when the records
  tickets exist, block 01 on the last of them too. `CODEX_HUD_*` variables, the local directory and history stay.
  Then main publishes at a moment with no jobs, worktrees or lands: (1) `gh repo create CartmanFatass/crewhud
  --public`; (2) rename local `main` to `codex-hud-main` and `universal-hud` to `main`, set `base` in
  `.hud/project.json`, point `origin` at the new repository, push `main` with full history (commit hashes in
  records stay valid) and no old tags; (3) bump to 0.3.0, `npm run release`, `gh release create v0.3.0`; (4) fresh
  clone in scratch, `./install` in a temporary home, README links checked; (5) re-run `./install` for the owner and
  update the Codex alias in Fishpref to `hud-codex`. The old repository is left alone; the owner may archive it.
- Spec §2.1 workflow clause slimmed into nine bullets (eb41b440, D-2026-11-28-04); no capability changed. The owner
  follows up alone on: using HUD on other projects, outcome metrics with toktrack, a cold-start install drill.
- 2026-11-26 (main session handing off): ticket batches run through `hud_tickets run` with lead acceptance
  (`handback_to: "lead"`); unattended trial 3 was clean and unattended/01 is done. Queues `chores` and `home-tidy`
  run on their own and leave one end notice on the run record (`hud_read({job: <flow>})`). imp: fixed `sol`
  high, cap 3 (owner 2026-11-27); repairs go to `frontier-imp` (Astra xhigh).
- herdr fork (`~/projects/herdr-hud`, branch `hud`): installed 0.9.5-hud.f6236449 on the owner's word 2026-11-26
  (adds 23 dock, 25 collapsed-sidebar icons, 26 sidebar tree groups, 28 select-send via OSC 52, 29 cursor on
  reverse-video cells); live handoff needs `--import-exe ~/.local/bin/herdr --expected-version <v>`; rollback
  `~/.local/bin/herdr-0.9.5-hud.6e0d5d7e`. Owner confirmed 28 and 29 live; 16-29 done except 24 (HUD uses the dock,
  next). HUD 27 landed (1f60edeb): new workers report `hud_group`/`hud_subgroup`, main sessions `hud_group` on start.
  Judge fork regressions single-threaded (parallel env-lock race, HUD-FORK.md known failures).
- Ticket store (D-2026-11-26-06, `docs/design/ticket-store/README.md`): tickets move to per-feature
  `.hud/tickets/<feature>.json`; run q4d41eea7199f2815 covers ticket-store/01-05 (03 waits on nav-redesign/07, 09;
  05 waits on toktrack hud-ticket-json/01, owner-approved deletion of `.scratch/*/issues/*.md`). mcp-latency/03
  wontfix (superseded).
- Runs: nav-redesign qb33acad6613a3dd4 (01-03; 04-09 need a new run when it ends), chores follow-ups 16-17
  q4cb6b4851e0cf926, ticket-store above. mcp-latency run q7370ba79c6022f53 in review.
- Owner tries pending: exec-page/02 (Execution Runs section); sidebar tree groups once new workers start.

- The product pivot is in `docs/spec.md` (D-2026-11-23-03): HUD is the operational workbench (execution, load,
  Objectives, owner requests), toktrack does history and insights. The owner approved all 23 removals in its
  "Removed by this spec" checklist; drafts and reviews are in `tmp/tasks/spec-pivot/`.
- Imp defaults to the `sol` preset with routing off; the owner configures placement and uses `even` to balance
  subscriptions (D-2026-11-22-30). Reviewer runs on `astra`.
- toktrack (separate repo) is landing the hud-insight pages and the 27-slice overhaul through ticket queues.

- 2026-11-26: the 2026-11-25 workflow deferral (D-2026-11-25-08) is lifted (D-2026-11-26-07): workflow/06 (ticket
  queue on the engine, main-composed graphs, lead acceptance) is landing. Older holds are in
  [PENDING.md](PENDING.md#in-progress-2026-11-25).

## Waiting for the owner

Only items that block on an owner decision go here (the bar and panel show each one as waiting); parked work and
todos go under Later.

## Later (todo, not waiting)

- Automatic main-session handoff trigger (token threshold, draft detection, wake freeze, mutation fence,
  `autoCompactWindow` setup): deferred by D-2026-11-28-01 until the manual `/handoff` has been used and toktrack
  compares handoff with compaction.
- Home repo pattern (https://aihero.dev/the-home-repo-pattern), raised by the owner 2026-11-28, under
  consideration. The pattern is one git repo that holds the shared skills, steering files and docs, plus one pointer
  line per child repo (purpose, local path, remote). Agents start from that repo and clone child repos when
  missing. Mapping: the shared content is Personal Standards (Fishpref), which stays outside HUD (§1, §3). HUD
  already holds most of the pointer layer: the `~/.hud/projects.json` registry, cross-repo tickets (`repo`) and
  per-project `.hud/`. Open points:
  (1) Consolidate the skills now split across Fishpref/standards, Fishpref/claude/skills, MyHUD/integrations/skills
  (product skills, may stay), ~/codex/MySkills and claudemain/skills.
  (2) Decide whether HUD derives the pointer list from the registry (add purpose and remote) instead of a hand-kept
  file. That is registry data, not standards, but confirm it against §1 before building.
  (3) Decide where cross-project main sessions start. Claude Code keys auto-memory by cwd, child-repo CLAUDE.md files
  are not auto-loaded from outside the tree, and `.hud/` roles and trust are per project.
- Remote owner decisions (phone/watch prompts with a recommendation and options; owner uses Android, rich phone,
  simple one-tap watch): research only, parked 2026-11-26. Survey and the private Cloudflare Worker alternative in
  `docs/llm/remote-decisions-research-2026-11-26.md`.
- Multi-device: two more laptops (one daily, one to become an Ubuntu dev machine). herdr already connects saved SSH
  machines in one window (`docs/next/.../connecting-machines.mdx` in the fork); HUD is single-machine (spec §3
  "cross-machine control is a later TODO"); `machine add` would install upstream herdr, so the fork must be installed
  on the dev box first. Gather: daily laptop OS, where main and workers run, same LAN or remote access. Parked.
- Advisor Objective paused by the owner (D-2026-11-26-07); PENDING.md keeps the advisor injection scope, gate
  concurrency and `docs/neon-proposal/` notes.
- unified-left parked by the owner 2026-11-28: satisfied with the installed sidebar (fork bdd7789a), not core
  experience. 01-03, 05, 08, 09 landed; 04, 06, 07, 10 wontfix (reopen to resume; 10 would remove the second
  grouping path). Root cause of its sample deviation: `tmp/tasks/UL-DEVIATION/README.md`; guards in handoff/07-09.
- Check whether Gemini models (neon, carbon) cause more drift from the brief/sample than others ("known for
  hallucination"). Known cases: variant C frames drawn by carbon (oracle jafbaad7f019a595d) invented new page
  content and dropped sidebar elements; unified-left/03 (neon) shipped far from frame C1. Compare against sol/astra
  jobs with the same kind of brief; measure drift by the reviews' scope findings and sample mismatches, not by
  main's verdict.

## Next

- M1 and M2 are accepted: both landed, the milestone review's blocking findings were fixed in 47d29bbc, and the
  live check passed (same machine-wide counts and WSL load in every bar; explicit STATE requests ordered on the
  board). Optional left: duplicate Classic/Split frames in `tests/fixtures/project-page.mjs`.
- M3 is accepted: tickets pivot-m3/01–05 landed, the milestone review's blocking findings were fixed in 9342cacd
  (plus 876197b0, 2a49c2d9), and the M3 Try passed on a synthetic two-project home (paused project and ticketless
  result found on Home, evidence opened, request resolved through `hud_objective` and cleared everywhere).
- The load display is compact per-role icons and C/M/S readings (D-2026-11-23-05, cfab9054).
- MyHUD and toktrack keep `.hud/objectives.md` through `hud_objective`; the owner's other registered projects get one
  only when their own sessions create it.
