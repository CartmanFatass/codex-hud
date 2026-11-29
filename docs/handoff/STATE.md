# State of the universal-hud effort (2026-11-28)

Milestone: pivot M1–M3 accepted (M3: manage outcomes across projects); 0.2.0 is the baseline; the spec implies no M4

[Archived slice rows](archive/STATE-slices-2026-11-22.md); current progress lives in the tickets and land records.

Older handoffs: [2026-11-03 to 11-14](archive/STATE-2026-11-03-to-11-14.md), [2026-11-18](archive/STATE-2026-11-18-now.md). Other history: [documentation archive](../archive/).

## Now

- 2026-11-29: **feature freeze, design review** (D-2026-11-29-05 to -07). Runs already in flight finish, and no new
  feature run starts. The standalone publish waits.
  - Hotspots: done, oracle and carbon side by side (`tmp/tasks/DESIGN-REVIEW/`).
  - ARCHITECTURE §8 has the new Domain modelling rules (ba206afe).
  - Deep reviews are done for queue-land, notices and projection (`tmp/tasks/DESIGN-REVIEW/deep/<area>/{oracle,carbon}.md`).
    Merged refactor runs, each with a bounded escalation rule (repair only on a named violated property):
    - notices, run qa7cd61086c106006: 01 landed, 03 running. 02 was too large (estimate 515-585 lines, cap 450) and is
      split into 04 (QA codec and one answer plan), 05 (rights and request views) and 06 (bounded FIFO and quiet tick).
      07 (all producers sign settlements) follows 03.
      When 03 settles, run `notices` again; 02 is wontfix, so the stopped jobs j1e06eb78499a0a13 and j320f8a360f02a4f5
      are not adopted. The `hud-notify` unpublished-question lane stays as one named exception (owner cut N8).
    - projection/01-03, run q07eb350093bb13ac (03 waits on notices/04);
    - queue-land: 01 stopped twice at the producer boundary (council, browser and Sonic salvage settle unsigned) and is
      replaced by 05, blocked on notices/07 (every settlement producer signs through commitSettlement, after notices/03).
      02-03 wait on 05. Run `queue-land` again once notices/07 lands.
  - Dispatch deep review: start it once place-identity/11 lands; inputs are in `tmp/tasks/DESIGN-REVIEW/deep/dispatch/inputs.md`.
  - **Owner request:** choose the cuts in `tmp/tasks/DESIGN-REVIEW/owner-cuts.md` (20 rows, main's recommendation
    per row; N3 and Q6 need spec sentences approved).
  - place-identity (design `tmp/tasks/PLACE-IDENTITY/design.md`, cut C only): 01-10 landed. Review rounds were stopped
    at the third repeat of the same kinds; closing ticket 11 (delete the whole-run writer arm, codec-only `job.json`
    ingress guard, bound Clear offers, doctor diagnostic) runs as qdcb3f706f03ee6cf with a final-round rule. Older
    follow-ups are in the dispatch inputs. A legacy reopen whose role was deleted now refuses before launch (08, by design).
  - review-process/01-05 landed; milestone review j626739db901ae4ce accepted (run q1e846ab88c623a05).
  - worker-guard/01-05 landed; run stopped at the third bypass of the same kind (D-2026-11-29-09). Oracle writes
    `tmp/tasks` only with the native write tool. The guard's next step is the owner's choice (owner-cuts G1).
  - dispatch-fixes/01-02 landed; run stopped at the second escalation of the same kind (pre-launch evidence from a
    worktree checkout failure; prewalk admission owned twice). Both go to the dispatch deep review
    (`tmp/tasks/DESIGN-REVIEW/deep/dispatch/inputs.md`).
  - Incident 18:29 UTC: helper Sonic jfbc73781775fb8dc overwrote `~/.hud/roles/imp.json` with a fixture (an `export
    HOME=... HUD_HOME=$HOME/.hud` expansion bug); main restored it (sol). Protection is the owner's choice (owner-cuts G2).
  - Review-process follow-ups: the automated citation check over-flags (the leads verified every flagged citation), and
    the milestone commit list missed the first commit of a two-commit landing (place-identity/01).
  - Settings: repairs on plain `sol`, `frontier-imp` paused; Sonic even pool (deepseek, qwen); machine cap 4, sonic
    4, imp 2. Scouts and helper Sonics are not capped (input for the dispatch review).
- 2026-11-28 (owner asked for advice on the mature project; decisions in this session): Objective `land-flow`:
  gate step 3 went from a 129 s median (11-23, 143 test files) to 334 s (11-28, 194 files) with 49 rerun-pass flakes
  in two days. Root cause (jd7bfd58249fc8363, report in its job dir): the 11-23 runs used 15 slots, not 8; 61% of
  slot time is in files added since, mostly full-lifecycle workflow suites; MCP import graph doubled. Its fix
  (size-ordered runner, private compile cache, no env proxy in children, `stopChild` teardown) landed as e0b48be3: quiet
  step 3 318.6 -> 272.8 s, ten full runs green. 200 s not reached; the remaining lever is repeated lifecycle setup
  in the workflow suites (not started). land-lock/01-03 landed (1570cb93, 57a441fa, 7fa853f0):
  a ticket commit during a land reports deferred; lands serialize on `land-queue` and hold `main-checkout` only
  while publishing; `land.neutral` (spec, decisions-log, delegation, `docs/handoff/`, `docs/reviews/`) skips a
  re-gate. Any other main commit during a gate still re-gates that land once.
- Objective `records`: Objectives and owner requests move to one typed `.hud/objectives.json` per project with
  derived progress and a per-field stale mark (owner 2026-11-28; worker reports stay Markdown). Design:
  `docs/design/record-store/README.md` (oracle j8103926f6e85e80e). Tickets record-store/01-07: 01 first; 02 also
  waits on land-lock/03; 06 lands in toktrack; 05 has main review. 01 and 05 landed; since 01, `hud_objective`
  refuses writes on unmigrated projects. MyHUD migrated 2026-11-29 with owner approval (8e9a148d). toktrack is the
  only other project with `.hud/objectives.md`; its preview refuses on prose in its STATE Waiting section and it has
  uncommitted edits, so migrate it when that work is committed. 07 stays needs-info until toktrack is migrated and
  the owner approves the spec sentences in the design §6.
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
  high, cap 3 (owner 2026-11-27); repairs run on plain `sol` too (`repairPreset`, D-2026-11-29-04).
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

## Later (todo, not waiting)

Parked work and todos go here. Items that block on an owner decision are owner requests, which the bar and panel
show as waiting.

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
