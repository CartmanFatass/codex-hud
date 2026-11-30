# HUD product decisions log

`docs/spec.md` states the current boundary. This log records provenance and superseded decisions.
Dates are the owner dates in the source spec unless marked *recorded*: a spec revision date, not a
separately attested owner decision. Short refs `DD.NN` expand to `D-2026-11-DD-NN`. Section refs point into
`docs/spec.md`.

## 2026-11-30

- **D-2026-11-30-01** (§2.3 retention; owner cut N3): Owner: a closed headless Sonic job directory no longer waits
  seven days. Its native copy is protected only until `sonic-session.jsonl` is copied to pi's session store and its
  report is in the cold archive; then the ordinary one-day job expiry applies. A failed copy keeps the directory for
  the next sweep. Other headless pi jobs keep the seven-day rule. Cause: closed Sonic scouts were 79% of live job
  directories (1,808 of 2,280) and most of the stale unread backlog a new main inherits (watch catch-up, notices/08).
  Correction before approval: the N3 proposal said the session already stays in `~/.pi/agent/sessions/`; it does not
  (`preserveSessions` copies only `sessions/` folders, and every Sonic directory measured held its only copy), so
  the copy step is part of the decision. Ticket notices/09.
  Owner, same day, replacing the copy step before it landed: the cold archive is the preserved copy. A closed headless
  Sonic job waits only until its raw snapshot (holding `sonic-session.jsonl`) and its report are in the cold archive;
  nothing is copied into pi's session store. Cause: Sonic sessions record the project root as cwd, so copies would
  flood the owner's pi resume list for that project (about 80-500 a day, about 75 MB a day, no cap). Accepted cost:
  the raw member falls under `retention.coldRawCapGB` trimming, and toktrack sees a Sonic session in `jobs/` for one
  day instead of seven.

## 2026-11-29

- **D-2026-11-29-01** (§2.1 placement): Owner: Pi places name their account only as `provider/local-id` in
  `model`. A place or one-job override carrying `--provider` in `pi_args` is refused with a hint to write
  `provider/model`; only that place is refused, the rest of the role file keeps working. HUD and the Roles editor
  no longer rewrite `pi_args`. Approved removal: `--provider` support for Pi places. Cause: six milestone rounds of
  account and quota mix-ups (role-presets/08, 12, 14, 15) came from deriving or folding the provider; no owner
  role used `--provider` (role-presets/16).
- **D-2026-11-29-02** (§2.1 placement; extends 29.01): Owner: Pi model and thinking come only from a place's `model`
  and `thinking` fields. A place or one-job override whose `pi_args` carries `--model`, `--thinking` or `--provider`
  is refused alone with a hint; other `pi_args` still pass through. Resuming an older receipt whose `pi_args`
  placement flags disagree with its fields is refused, not guessed. Approved removal: placement flags in Pi
  `pi_args`. Cause: a seventh milestone round found dispatch, Roles and resume reading different sources; no owner
  or bundled role uses `pi_args` (role-presets/17).
  Main, same day, within this decision: `--models` counts as a placement flag; a resume refuses any receipt whose
  `pi_args` carry placement flags, without comparing (no such receipt existed in `~/.hud/jobs`) (role-presets/18).
- **D-2026-11-29-03** (§2.1 Roles): Owner: in the Roles editor, a role with any refused place is read-only; it shows
  the diagnostic and the file to fix, and offers no edit or add for that role. Approved removal: the repair targets
  for refused places (role-presets/17-18). Cause: ninth milestone round found both repair paths unsafe (council save
  fails; a legacy file save re-activates the refused model) (role-presets/19).
- **D-2026-11-29-04** (workflow; §2.1 Roles): Owner: stop local repairs on role-presets. Seven review rounds each
  found another consumer that derives Pi place identity or the stored role shape on its own. The cause is process
  (one finding per repair ticket, an open-ended review over the whole run range), not imp capability. Run
  q62cdf21b0a5a92a8 is cancelled; role-presets/20-21 are on hold. Next: an oracle design (one resolved-place module,
  one writer, cut candidates for the owner), then imp refactor tickets with invariant acceptance and one bounded
  review. Imp repairs stop escalating for now: `repairPreset` is `sol`, and no `frontier-imp` dispatch.
- **D-2026-11-29-05** (workflow; milestones): Owner: feature work pauses because the features meet the spec. The next
  phase is a design review aimed at maintainability; performance is only recorded. Runs already in flight finish,
  and no new feature run starts. The standalone publish waits until after the review. Review history picks where to
  look: first an oracle classifies recurring findings, then the top 3-4 hotspot subsystems get deep design reviews
  against one checklist, and the other subsystems get a short pass. The results are domain-modelling rules for
  ARCHITECTURE §8, which has none today, and a refactor list the owner chooses from.
- **D-2026-11-29-06** (§2.1 Roles): Owner, on the place-identity design (`tmp/tasks/PLACE-IDENTITY/design.md`, oracle
  ja9fdca077e72d6e3). The design is one resolved-place module, one Roles writer and invariants I1-I7.
  - Approved removal: cut C. Owner `harnesses.json#catalog.pi.models` rows no longer feed the offline Pi picker; the
    key stays on disk, and configured and manual model IDs keep working. No owner rows existed.
  - Cuts A, B, D, E and F are declined: case variants fold for identity, inherited-preset edits are materialised by
    the writer, bare IDs and unset models stay distinct, and healthy legacy singles and partial councils stay
    editable.
  - The three refactor tickets wait for the design-review hotspot results, so the new §8 rules go into their
    acceptance.
- **D-2026-11-29-07** (workflow; ARCHITECTURE §8): Owner, on the two hotspot reports (oracle j587b92602733b9a9, 188
  findings; carbon jc099a49899166bc5, 440 findings; `tmp/tasks/DESIGN-REVIEW/`).
  - Deep reviews use the merged four areas, each run by oracle and carbon side by side:
    1. ticket queue, land and unattended;
    2. notices, tasks, permissions and delivery/cleanup (including runtime settlement writers and repair-route/04);
    3. the collectors-to-render projection;
    4. dispatch, after the place-identity tickets land.
  - Main adds the merged domain-modelling rules to ARCHITECTURE §8.
  - Two process changes are approved now:
    - the milestone review brief lists the run's landed commits instead of `start_head..HEAD`;
    - resuming a run after a repeated-kind escalation requires a design reference or an explicit reason.
- **D-2026-11-29-08** (workflow; oracle guard): Main, under the owner's grant that oracle may write documents
  and the D-2026-11-29-04 rule (the second escalation of the same kind triggers a design, not another repair). Oracle
  writes documents under `<root>/tmp/tasks/` only with the native write tool. Its Bash scratch exemption covers one
  simple command writing to `/tmp`, `/dev/shm` or the job directory. A compound or substituted command that
  contains a write is refused, because a single check across segments cannot see paths that earlier segments
  move (review jfe09919436a192cc). Ticket worker-guard/05.
- **D-2026-11-29-09** (workflow; oracle guard): Main, at the third escalation of the same kind (run
  q7ce1963f00dd311c, review j1f97183c1f6f4f22): `ls docs | xargs -n 1 rm` passes the base read-only Bash classifier,
  in every read-only mode, and has since 9d816cb8 (2026-11-25). The run is stopped, and no further pattern repairs go
  out. The Bash guard stays a pattern-matching backstop against accidental writes (spec §4), not a sandbox. Whether to
  add a real read-only boundary (for example bwrap) or keep the backstop with a narrow `xargs` fix is the owner's
  choice (owner-cuts G1).

## 2026-11-28

- **D-2026-11-28-01** (§2.1 main-session handoff): Owner, on the pre-compaction handoff proposal
  (`tmp/tasks/WORKFLOW-HANDOFF-PROPOSAL/proposal.md`): build the reduced form first. `/handoff` or
  `hud handoff switch`, started by the owner or main, starts a same-workspace successor with the predecessor's launch
  flags (never wider), waits for its read confirmation, then closes the old tab so jobs move over; any failure keeps
  the old session. Deferred until the manual form has been used and toktrack compares handoff with compaction: the
  token-threshold trigger, draft detection, wake freeze, mutation fence and setup editing `autoCompactWindow`. The
  stamp and the pointer-only skill (handoff/04) and the rule-sync and citation slices (handoff/05-06) shipped
  separately without a spec change.
- **D-2026-11-28-02** (§2.1 roles and presets): Owner: too many worker kinds were exposed, but cutting capability was
  rejected (a bundle of profiles inside `general` and a list of eight removals went too far). Decision: drop
  `general`; every role takes presets and one-job overrides the same way, defaulting to its active preset; main may
  pick among the owner's presets, raw `on`/`model`/`thinking` only on the owner's request. Single-model roles become
  presets: `frontier-imp` -> imp preset `frontier` (Astra xhigh, the repair preset), `prototyper` -> imp preset
  `neon`, `innovator` -> oracle preset `carbon`. Removed: the general role and cap, instruction borrowing,
  imp->general overflow. Rejected: hiding roles with a `listed` flag (kept the role sprawl), profiles inside general.
- **D-2026-11-28-03** (§2.1 concurrency): Owner: concurrency has two real constraints, the machine and subscriptions
  (about five concurrent streams each; more only drops streams). Subscription pools by model family (GPT, Gemini,
  Claude), 5 each by default and configurable; a full pool queues the job rather than switching models (switching
  put imp on Neon in the unified-left deviation). Machine-wide cap 6 on running workers. Sonic is pay-per-use and
  keeps its own cap (9), outside both. Per-role caps stay optional; the old imp cap of 3 is superseded.
- **D-2026-11-28-04** (§2.1 workflows; *recorded*): Owner agreed to slim the workflow clause. The single 53-line
  bullet became nine bullets (tickets, engine, shipped templates, cost, asking, repairs, lead acceptance, main). No
  capability or authority changed. Moved out of the spec, already stated in `reference.md` (Fixed batches, Composed
  workflows) or carried by the shipped role files: scout kinds, the council member effort, synthesizer alternatives,
  browser file index and two-report minimum, the batch slot reservation, the costly-run thresholds (50 Sonic items, 2
  MiB, 12 other items), the three-assumption trigger, the failure-policy parts and the lead packet and closing
  mechanics. The 25.08 deferral note is history kept here (D-2026-11-25-08, D-2026-11-26-07).
- **D-2026-11-28-05** (§2.2 Project, §2.3; supersedes the file syntax of D-2026-11-23-04 at cutover): Owner, after
  MyHUD's own Objectives were found stale (`herdr-fork` said "build the fork" two days after the install): HUD's
  maintained records become typed data like tickets. One committed `.hud/objectives.json` per project holds stance
  and priority, declared Objectives and unresolved `rN` requests, written only through `hud_objective` and the ticket
  hooks. Progress, latest landing, last activity and a per-field "possibly stale" mark are derived at read time and
  never stored. Approved removals: the hand-editable `.hud/objectives.md` and the STATE Waiting section as the home
  of requests. Rejected by the owner: converting worker reports ("临时文件没有维护负担"); they stay Markdown.
  Migration is per project, preview then apply, and refuses rather than guesses. The spec text changes at cutover
  (record-store/07); design in `docs/design/record-store/README.md`.
- **D-2026-11-28-06** (§2.1 land; *recorded*): Land holds `main-checkout` only while publishing; a separate
  land-queue lock keeps lands serial; a project may list gate-neutral paths (`land.neutral`); a ticket commit during
  a land reports deferred. Cause: the lease was held through a 5-7 minute gate, so ticket commits timed out and docs
  commits forced second gates (land-lock/01-03).
- **D-2026-11-28-07** (§1, §2.4): Owner: publish as its own repository named `crewhud` under an own MIT licence, with
  no statement of descent from codex-hud. Commands `codex-hud`/`codex-hud-fonts` become `hud-codex`/`hud-fonts`;
  `CODEX_HUD_*` variables, the `hud` command, the local directory and the Git history stay (standalone/01-02).

## 2026-11-27

- **D-2026-11-27-06** (§2.1 placement): Owner, after two features (toktrack capacity, unattended delivery) needed
  four or more review rounds on even-pool Neon/Sol and were then handed to Astra at xhigh: repairs go straight to
  Astra xhigh, through a dedicated role `frontier-imp` (Astra, xhigh; frontend-imp unchanged). A repair job (a repair
  ticket, or a repair started after its source job closed) goes to frontier-imp instead of imp placement. Main kept
  land-gate repairs and native-session resumes on the source worker: they continue the same session and are mostly
  mechanical; a gate that still fails after two repairs pauses to main, whose repair then escalates. A blind
  comparison of three Neon/Sol commit pairs (j9e5f406949b85070) found only a weak difference, so the rule escalates
  the repair rather than demoting either model.
- **D-2026-11-27-05** (§2.2 Home): Owner: one left panel as a feature integration that makes herdr's navigation
  sidebar richer, not a HUD-drawn replacement (the converged plan in `docs/design/unified-left/plan.md` was rejected
  as too mechanical: it made navigation and HUD pages exclusive and dropped sidebar functions). From oracle
  jafbaad7f019a595d's three zero-drop variants, previewed in the terminal, the owner chose C: herdr keeps drawing
  the sidebar with every function it has; HUD adds open owner requests and a page launcher on top and each running
  workflow as a miniature graph inside its agents group; deep pages (Home cards, Project, Execution, Control) open as
  one center `◆ HUD` tab that focusing any workspace or agent hides again. Widths never change with runs: expanded,
  a 13-column rail, or today's 4-column minimal rail (icons and rules only; HUD adds `?N` and a state shape on
  folded runs), the folded form chosen in Settings, rail by default. The docked edge layout stays a setting.
  Main settled the oracle's small questions: Execution uses the sidebar's marks (`✓ ◐ × ? ○`), and focusing a
  workspace while Project or Execution is open selects its project. Rejected: A (a 40-column blade beside a rail
  compacted to 13 columns) and B (one column split into a navigation deck and a HUD deck). Supersedes the right
  dock and its collapsed workflow rail from 27.04; push stays the dock default when docked.
- **D-2026-11-27-01** (§2.2 Home): Owner, after using the dock: it is less flexible than the old split pane (no
  collapse, width only via Settings, fixed right edge, not usable as an ordinary pane). Keep the dock (one panel per
  session, survives tab switches, overlay without reflow, no orphan panes) and add the flexibility in the fork:
  collapse/expand without stopping the panel, drag-resize, right/left/bottom placement, and pane behaviour (focus
  navigation, copy mode, zoom). Rejected: reverting to the split pane, or a pop-out toggle between dock and pane.
- **D-2026-11-27-02** (§2.1 worker permission prompts): Three milestone reviews of the unattended run each found five
  blockers in which automatic approval pressed keys on operations it had not proven confined and reversible; patching
  per finding did not converge. Owner: narrow, then ship. Git commit/stash/rebase, recursive chmod and search,
  commands that carry `cd` state across separators, native edits whose base directory is ambiguous and deletion under
  external scratch/temp roots go to main. Rejected: a third repair round on the wide rule; switching automatic
  approval off entirely.
- **D-2026-11-27-03** (§2.1 run branches): Owner: the lead or main already decides each repair after acceptance, so
  drop the fixed two-round cap there (and its inheritance by later runs). The lead escalates instead when a review
  repeats a kind of finding an earlier round already repaired. The automatic land-gate repair, which nobody judges,
  keeps its cap of two. Supersedes the "at most two repairs" bound for acceptance repairs.
- **D-2026-11-27-04** (§2.2 Home): Owner: the overlay dock covers other clients when switching tabs, and the dock
  should be an independent presence like the left sidebar. Push becomes the default (overlay stays a setting).
  Council jbaf79c129bfb3a93 converged on: left stays herdr's navigation rail (role and state both visible, not
  colour only); right is the push dock, collapsing to zero width with a small handle at the right end of the tab
  bar; `prefix+d` works from a cold start; `q` hides instead of quitting; event-driven collapsed state instead of a
  250 ms poll; narrow terminals open the dock zoomed. Rejected: a right-side narrow rail repeating worker rows the
  left sidebar already shows; a left-only design that moves HUD sections into herdr's sidebar (high fork risk).
  Handle content: owner chose the near-invisible form (`«` when calm, `?N «` with open owner requests); rejected
  a badge row with failed and running counts. The visual form settles through a design sample.
  Revised the same day after the first sample (owner): the collapsed right side should show projects and their work,
  not repeat workers. While a run is active, the collapsed dock is a narrow rail with each active project's running
  workflow graph in miniature (step shapes, clickable into Execution); with no active run it shrinks to the handle
  above. Left sidebar: state shape glued to the role glyph (`◐⚒`); a folded group in the 4-column rail shows its
  strongest state shape instead of the count (count stays when expanded).

## 2026-11-26

- **D-2026-11-26-12** (§2.1, §4): Owner, on review finding #1 of the workflow/06 milestone (main's shell can run
  `hud workflow allow` / `hud council allow` itself): keep the grant check, keep issuance an ordinary local command,
  and rely on the prompt rule that main asks and never grants itself. No owner-only issuance path for now.
- **D-2026-11-26-11** (§2.3): Owner: HUD's data is valuable, keep it. Pruned jobs move into a compressed cold archive
  instead of being deleted: text (brief, report, Q&A, records, flow/land records, gate logs) forever, raw transcripts
  capped (default 20 GB, oldest raw dropped first). Measured: text about 10-15 MB a day, raw about 180 MB a day,
  598 GB free. Supersedes the "no brief or report text" part of 22.16 for the cold archive (fact rows stay
  prose-free). Claude Code keeps its own 30-day transcript cleanup (owner's choice).
- **D-2026-11-26-10** (§2.1): Owner, after a frontend-imp Claude pane waited on a permission prompt to remove its
  own scratchpad files: low-risk worker permission prompts are answered for the worker (command confined to the
  job's worktree, task dir, scratchpad or temp, reversible, no network write, secrets, push or install); anything
  else goes to main with a recommendation, and reaches the owner only if main escalates. Recorded on the job.
- **D-2026-11-26-09** (§1 display rule): Owner on the live Execution page: drop the 画面 screen thumbnails on worker
  cards (and the periodic screen reads), and draw the workflow as a metro map: stations are workers, lines are the
  order and dependency logic, state by mark and colour, no per-node text; one detail line for the station under the
  cursor. Replaces the vertical-wave rows of `docs/design/tab-roles/README.md` §3 (now §3a). Visible removal
  approved by the owner's request.

- **D-2026-11-26-08** (§2.1 runs): Owner: runs must not stall on permission-style waits. Three queue runs paused
  because workers listed "owner live try remains" as `Blockers:`. A pending live/owner try is a hint recorded in the
  run todo, never a blocking reason; other Blockers go to the lead like scope assumptions; an escalated owner matter
  holds only its ticket and dependents, everything else keeps running (ticket unattended/NN). Main also stops
  asking for the owner's word on decided, reversible steps such as installing a tested herdr fork build.

- **D-2026-11-26-07** (§2.1 workflow): Owner lifted the rest of the 25.08 deferral: workflow/06 (main-composed
  workflows with check and hand-back steps, `hud_workflow`, owner grant for costly runs) goes ahead; the ticket queue
  on the engine (workflow/05) and lead acceptance (07) had already landed. Owner also paused the advisor Objective
  (shadow tries 01-02 and the injection question 03 wait) and cleared every other ready ticket to start.

- **D-2026-11-26-06** (§2.1, §2.3, Removed by this spec): Owner asked for tickets as a data structure the MCP owns,
  easy to operate and to display (oracle ja3d49d8f6c9f0b56). Canonical store is per-feature
  `.hud/tickets/<feature>.json` in the repo (typed records: status, blockers, acceptance items, comments, landing,
  acceptance receipt), written by `hud_tickets` and HUD hooks under a local lock with no lease and no per-edit commit;
  HUD-written ticket files are folded into the landed commit (or `hud_tickets commit` when nothing lands), replacing
  the queued-receipt commit path of mcp-latency/02. Live claims and run stages stay derived from jobs and flows.
  The panel reads the JSON through a cached reader; `o` opens the JSON, `hud tickets show` prints Markdown.
  Owner approved deleting `.scratch/*/issues/*.md` after a lossless migration; toktrack switches to the JSON.
  Rejected: a private `$HUD_HOME` store (no public history; §3 rules out a ledger database).

- **D-2026-11-26-05** (§1 display rule, §2.2): Owner asked for distinct emphasis per tab with state still traceable
  (oracle j1d071a141ca7d3ba, `docs/design/tab-roles/README.md`). One grain per tab: Home = cross-project triage
  (requests, today's active projects with one-line goal and ≤ 3-day result, today, schedule); Project = one project's
  outcomes and scope (its own requests, Objectives by activity, drill Objective → Feature → ticket, no job rows);
  Execution = one project's hot area (workflow diagram, live cards, 24 h recently ended). Owner approved: requests
  scoped per tab (supersedes "every tab" in D-2026-11-26-04; `?N` badges stay), Home ticket bars and Unlinked row
  removed, Execution thumbnails 6 → 3 rows and the delegation tree folded into a one-line child summary on cards, the
  Project Progress page removed. No spec change.

- **D-2026-11-26-04** (§1 display rule, §2.2 Project): Owner found the Project tab hard to read and the Execution
  page hard to reach (its link sat at the bottom of a ~100-row page, finished jobs vanished, Enter on an Objective
  showed only evidence, feature bars opened nothing). Redesign as element-to-element navigation: a resident project
  strip under the tabs (activity marks, `[ ]` and click) replaces the folded project picker; the owner-request area
  sits at the top of every page across projects and takes no row when empty (requests only, per §2.2; failures and
  completions stay with main); Objectives sort by activity (live work, recent landings, waiting on the owner, idle),
  with fully done and paused ones folded into one row; Enter drills Project → Objective (features, tickets, its live
  and recently finished jobs) → feature (tickets, its jobs) → job Inspector, replacing the bottom Details list; the
  project-level Execution page becomes its own top tab (Home · Project · Execution · Control; owner: "attention on
  the hot area"), single-project per the §1 display rule, following the shared project strip and showing the live
  count on the tab; it keeps finished jobs in a "recently finished" section for 24 hours with result and landing
  state. Design sample first, then tickets.

- **D-2026-11-26-03** (§2.2 Home): The docked panel (fork plan Step 2a) does not fit herdr's modal popup; it needs a
  new fork dock layer (~650–850 Rust lines, Shape A: server-projected session dock, wire protocol unchanged) and
  deletes HUD's split bookkeeping. Owner approved the larger change, sequenced after the agy native-status fix
  (herdr-fork/21, 23, 24). Same day: agy status moves into the fork (herdr-fork/21–22), replacing the HUD-side
  turn-child scan of D-2026-11-17-05; Home hides Objectives with no open tickets and the Today card becomes one
  count line (home-tidy/01–02).

## 2026-11-25

- **D-2026-11-26-02** (§1 display rule, §2.1, §2.2, §3): Owner widened the boundary after reading what the herdr
  plans left out. A resident service is allowed where a feature needs one. A universal herdr-drawn statusline may be
  built, but native statuslines stay for now. Execution detail is allowed on a separate single-project execution
  page; the old ban was about Home, where the owner oversees several projects. A selection may go directly to a
  working job where a task gains from closer interaction. An unattended capability is wanted, as a service the owner
  sets up and switches on, never as monitoring. Fine-grained interaction (advisor side window, drag a pane to a
  worker, annotations) may be built at lower priority. Cross-machine control is a TODO, not now. Backlog with order:
  `.scratch/herdr-fork/plan.md` "Backlog (D-2026-11-26-02)".

- **D-2026-11-26-01** (§1, §2.1, §2.2, Removed): Next stage on the herdr fork, adopted from the converged plan
  `docs/fable-proposal/01-herdr-fork-final-plan.md` (Fable, Astra, Carbon proposals). Owner (2026-11-26): adopt all
  three steps as the `herdr-fork` objective, with draft-safe typing (plan 2c) moved into the first fork install;
  remove tmux from Codex panes; worker tabs hidden by default with a per-role visible setting; docked panel overlays
  by default, push as a setting. Defaults taken from the plan: a selection goes to main only; guarded typing replaces
  typed delivery per client after its live check. Rule: mechanism in the fork, content in HUD. First: housekeeping
  (herdr-fork/08 stock-path deletion, workflow/09, pi-worker and herdr-fork milestone reviews); the docked surface
  gets a feasibility check before its slice.

- **D-2026-11-25-09** (§1): HUD runs on an owner-maintained herdr fork. Owner: HUD already depends deeply on herdr and
  the direction makes it a deep herdr customization; herdr upstream is stable and its recent work is mostly GUI; this
  is personal use, so no upstream contributions, and upstream changes are taken selectively or the fork goes
  independent. Evidence (2026-11-25): pi-worker/07, /09 and /10 regressions and the /08 and /10 review blockers all
  came from HUD inferring from outside herdr what herdr holds (agent PID and start, agent recognition by process
  name, reused tab IDs with close events carrying no launch generation, tab close on agent exit); about 600 lines
  (`cli-invocation`, `tab-shell`, `reap-tab`, part of `worker-tree`) exist for that inference. herdr is Apache-2.0.
  Primitive list and plan: oracle j66f7c7b4cf976c21 (`tmp/tasks/herdr-fork/`).

- **D-2026-11-25-08** (§2.1 workflow): Complex workflows deferred. Owner: long automated flows fail more easily;
  small flows (prewalk) and mechanical flows (batch) are the right starting point, and a general engine lets a
  complex workflow be designed whenever it is needed. Build scope: engine with batch (workflow/01), prewalk (02),
  council (03, also fixes the council orphaned by an MCP restart) and land (04) templates. Deferred: ticket queue
  on the engine (05), main-composed graphs with owner grants (06), and the lead acceptance, temporary lead and
  test-version policy of D-2026-11-25-07 (07). Evidence gathered for the lead design before the deferral (44
  worker questions: 45 % answered with the default, 27 % overridden, about 1 in 44 needing owner-side judgement no
  ticket could foresee) is kept in `tmp/tasks/lead-paradigm/`.

- **D-2026-11-25-07** (§2.1 workflow; delegation loop): Acceptance leaves the main session. Owner: the main session
  is a session for discussing problems with the owner; ticket-style work should not need it to accept each result.
  A workflow ends (or pauses at a hand-back) with a qualified acceptance session that reads the reports, decides to
  finish, repair or continue along the declared branches, and is then closed through herdr. Gains: no main-session
  wakes or context per slice, no prompt-cache cost of keeping main waiting, no main turn per acceptance. Cost: one
  acceptance job per run (role `lead`: Claude Opus 5.5 high with the HUD tools, matching the main session, owner). Owner: this is
  project-lead acceptance like the main session's today, not code review; code review stays with the independent
  `reviewer` role per the convention, dispatched by the lead where required; a wrong verdict is caught later by the owner or main rather than at each
  slice. Main still starts runs and gets one end notice; uncertain items go to a todo list on the run (no wake); only
  blocking owner matters escalate to main. A run is an independent work stream and never depends on the main session being alive (a lead
  lives for one decision and is closed after it, so no
  orchestrator-like session lives inside the run (owner: a long-lived lead would only move main into the workflow); notices and escalations wait on the run for the next main session); main can look
  in at any time. Test-version default (owner, after 25 % of retained imp jobs
  were seen asking and all five questions that day took the worker's default): the goal is that workers rarely ask
  and are sure of their task. HUD checks tickets for gaps before a run; workers record `Assumed:` lines (run todo);
  more than three assumptions or one about scope pauses the run; a worker asks only when no default is safe, and the
  question goes to a temporary lead, the fallback (a resident lead would only be main again, owner); a run ends
  with one lead (owner: the final lead acceptance is kept as the guarantee that runs match today's low-parallel,
  main-accepted quality); owner matters pause the run as a blocker. The engine stays a free composition engine: these are template policies, and
  hand-back to a lead or main remains a step kind any graph may use. Owner's reasoning: tickets form a clear dependency path suited to automatic
  progress, same-model acceptance keeps behaviour consistent, and main's tool-call load drops sharply. Supersedes "hand-back to main
  for any judgement" (D-2026-11-25-05) and delegation steps 4–6 where a workflow runs the work.

- **D-2026-11-25-06** (§3; §2.1 workflow): Workflow details from the council design (synthesized by main). §3 no
  longer lists "workflow engine" among things HUD does not build; the runner is short-lived per run with no resident
  process. A large batch, which needs the one-time owner grant, is more than 50 Sonic items or more than 2 MiB of
  Sonic input, or more than 12 items of any other role. Plain batch submission stays one call (the call is main's
  confirmation).

- **D-2026-11-25-05** (§2.1 dispatch; workflow): Workflows return. Owner: batches and automatic prewalk show that any
  ordered execution should be automatable as a workflow. HUD had grown five separate fixed flows (prewalk, land,
  ticket queue, council, batch), each with its own runner, notices and failure handling. One deterministic runner now
  executes declarative step graphs; the five flows become shipped templates with unchanged behaviour. Owner choices:
  authors are owner templates plus graphs main composes at call time (validated before running); confirmation by cost
  (cheap steps start on main's confirmation; council, `pro`, browser roles or large batches need a one-time owner
  grant); order: build the engine and move batch and prewalk onto it first, then land, council and the ticket queue,
  then open ad-hoc composition. Reverses the WF1 deferral (scope convergence 2026-11-07) and the "general plan
  execution stays out" line of D-2026-11-22-19; judgement still hands back to main, and no model coordinates a run.

- **D-2026-11-25-04** (§2.1 dispatch): Council synthesis defaults to the main session. Owner: the main session
  converges the member plans and accepts the result; a council without a synthesizer argument uses `main` (no synthesis
  job). `pro` and Fable high stay selectable per council. Supersedes the `pro` default in D-2026-11-25-02.

- **D-2026-11-25-03** (§2.1 dispatch): Batch flow. A 140-job Sonic labelling batch (one `hud_create` per job, shared
  Sonic cap 9) exposed two faults: every create, queue position, checkpoint and settlement woke the main session
  separately (hundreds of turns), and the single oldest-first queue let the batch starve any later Sonic work for
  hours. Owner chose a batch flow with reserved slots over role-level priority alone or main-session self-throttling:
  one call submits the items, the batch runs at most cap minus two at a time, non-batch jobs of the role always go
  first, main gets one end notice plus failures and questions, and the batch stops, pauses or resumes as a whole.
  The per-package wake rollup (claude-mod/11) and batch cancel of queued jobs (eng-hygiene/11) stay as building blocks.

- **D-2026-11-25-02** (§2.1 dispatch): Council. Owner: for tasks high in both complexity and value a complete plan
  matters most, so on the owner's explicit request one brief goes to several strong models and comes back as one
  plan. Members write independent plans without seeing each other (default Fable high, Astra high, Carbon high, with
  oracle instructions); the synthesizer is the optional `pro` role (ChatGPT Pro in the browser, judged the strongest
  at synthesis), which converges them into one plan and lists disagreements and their resolution. Chosen over a
  cross-critique round (about twice the calls and time). A fixed flow like scouts and land: HUD runs only its own
  steps, never starts it on its own, and nothing chains after it. Members and synthesizer are owner configuration.
  Owner, same day: council costs real time and money, so the main session must not start it on its own judgement.
  HUD enforces this with a one-time grant (single use, 30 minutes, global) created only by an owner action: the
  `/council` command in the Claude mod or pi extension (not model-invocable), a panel key, or `hud council allow`
  typed by the owner in a shell. The residual risk that a model with shell access runs that command itself is
  accepted under §4 (trusted local tools); the refusal tells the model to ask the owner, not how to grant.
  Owner, same day: `pro` is not a required synthesizer. The synthesizer is chosen per council from `pro`, Fable high
  (local) or the main session (no synthesis job; main converges the member reports with the same template); the role
  file sets the default. `pro` reads the owner's GitHub itself, so its brief carries an index of the original context
  files (repository, commit, paths; files not pushed are marked local-only) instead of their bodies.
  Owner, same day: members and synthesizer are named presets in the council role file (`members`, `synthesizer`, with
  `main` reserved), overridable per `hud_create`; behaviour follows the preset's harness, so adding a model needs only a
  new preset entry.

- **D-2026-11-25-01** (§2.1 dispatch): Who chooses prewalk scouts moves from the Decision API to the dispatching
  session. Owner: deciding what to look up before a job is the orchestrator's job; it also drops a Decision API
  dependency and lets work be split sensibly. The orchestrator wrote the brief and knows what is unknown, so it names
  0–3 scouts, each with a kind and a specific question (the same kind may repeat, for example two code scouts on two
  modules); the Decision API saw only the brief's first 4000 characters and answered yes/no per kind, and every scout
  searched with the whole brief. For roles with prewalk on, a dispatch must state its scouts (an empty list skips),
  so the step stays automatic without relying on memory. The pool pick stays with the Decision API. Supersedes the
  "how much is the Decision API's call" part of D-2026-11-24-05.

## 2026-11-24

- **D-2026-11-24-07** (§2.2): Owner: fixed answers plus automatic triggering is exactly where the low-cost, fast
  Decision API belongs. Rules work the same way: with an owner rule list, the shadow names which rules a reply broke
  (several at once). Injecting advice into the session context (mod, pi extension) is also wanted, but only after a
  shadow trial.
- **D-2026-11-24-06** (§2.2): The owner asked for an advisor like oh-my-pi's (a model that keeps rules and watches the
  main session's context, recommending skills or giving hints). omp's advisor injects `<advisory>` notes into the
  main session every turn; the owner found that too intrusive and chose a **shadow mode** first: recommendations are
  shown to the owner only, never injected. First use: skill libraries the owner keeps out of the context (for example
  the mattpocock skills); the owner copies a recommended skill's path into the session when wanted. Context is the
  owner's latest message and the previous reply only (as omp's auto-prewalk judge). Rule checks and an LLM tier are
  later options. Narrows "no display-side model calls" by this opt-in switch.
- **D-2026-11-24-05** (§2.1 dispatch, §2.2 Decision API): The owner generalised the pool pick into **prewalk**, a step
  before a worker starts, of two kinds: a Sonic scout gathers the relevant files and facts, and the Decision API
  makes fixed-set choices. Goal: take cost pressure off the strong models (imp, oracle, frontend-imp) and let HUD
  do this dispatching automatically instead of the main session asking for a scout each time. Whether a role
  prewalks is the owner's switch per role file (owner: strong roles such as oracle need broad information most of
  the time); how much is the Decision API's call: 0–3 Sonic scouts by the size of the task, of fixed kinds (code,
  project docs, web sources; Sonic gains web fact gathering); a caller can still name or skip a scout; failures never block the dispatch; toktrack compares jobs with
  and without prewalk. Narrows "no other automatic role chaining" by exactly this step.
- **D-2026-11-24-04** (§2.2 Decision API, §1 Personal Standards): Inspired by the even rotation over preset pools,
  the owner asked that the Decision API pick styles and elements from the Personal Standards frontend style pool by
  task, shielding owner and orchestrator from that choice. Chosen over the frontend worker picking for itself: a
  separate, recorded, switchable decision. A fourth execution-side Decision API use, generic: a role file points at
  an owner pool directory (contents stay in the Personal Standards repo); a brief that already names pool entries
  makes no call; failure falls back to the pool's quick default. The personal-frontend skill then tells the owner
  the pick in one line instead of asking first.
- **D-2026-11-24-03** (§1 Personal Standards, §3, §5 approvals): The owner asked how to handle choices that are
  unimportant one by one but reusable (here: toktrack web's look). Same root as 22.28 and the 2026-11-09/11 panel
  cut: owner attention is scarce, so a settled taste should be codified once and reused (the owner's 2026-11-23
  "preference engineering" discussion: explore, codify, exploit; approved and rejected examples; profiles by kind of
  interface; candidates confirmed by the owner). Per §1 these live in an external Personal Standards repo and
  skills, not in HUD. A same-day HUD store (`$HUD_HOME/preferences`, d0087cf6) contradicted §1 and was reverted.
  Owner clarification: frontends come in two kinds. **Showcase** (shown to others) defaults to light, in the style of
  toktrack web variant B light; **personal tools** (the owner's own) default to dark, either variant A (dense
  instrument panel) or variant B dark with the owner's tweaks. These are candidates for the Personal Standards
  frontend profile, pending the owner's confirmation (§5: the owner approves personal standards).
- **D-2026-11-24-02** (§2.2 Home): The owner asked for a card area under the projects and for time management
  across projects. Settled `docs/design/home-cards/` (4ec4915b): a **Today** card (landings, finished and failed jobs
  by role, gate first-pass vs retried, today only) and a **Schedule** card (dated owner items in a private
  `$HUD_HOME/schedule.json`, written only through a new `hud_schedule` MCP tool, countdowns, overdue in amber, plus
  active projects quiet for over 2 weeks; paused and maintenance skipped), a Home tab badge for items due today or
  overdue (separate from `?N`), the gate line kept. Brings back "done today" in card form (removed 2026-11-23).
  Owner also changed Home membership: only projects active today are listed; the others fold into one row that a
  key expands ("我想看其他的项目我会自己展开查看"), replacing "all registered projects" in §2.2.
- **D-2026-11-24-01** (§2.2 Home, §2.3 Project): The owner found Home without design (wrapped and cut rows, no
  one-glance progress) and Project repeating it. Settled `docs/design/home-portfolio/` (74836d56) as the build
  template: one block per registered project with a liveness mark, per-role load and age on its header and one
  stacked ticket bar per Objective; Project carries the depth (full titles, next, per-feature bars, jobs, results,
  evidence) and no Home summary; the README's ten text layout rules. Owner answers: drop Home's pane load line
  (visible deletion approved); a result stays on Home for 3 days; paused Objectives show grey bars.

## 2026-11-23

- **D-2026-11-23-05** (§5 M2): The owner found the M2 load text (`HUD (OS): N running, M queued`, `WSL: CPU … RAM …
  GiB`) too wide and lacking the per-role view. The machine-wide load shows one icon and count per role again
  (statusline-workers/03 icons, sonic last), a queued clock only when jobs are queued, and no segment when idle; local
  load shows `C`, `M` and `S` percentages in three theme colours (owner's choice over icons, for legibility), swap only
  at 10% or more. No scope prefix. Landed in cfab9054.
- **D-2026-11-23-04** (§2.2, §2.3, §5): Objective syntax for M3, from the owner's grill. Each registered project
  keeps one committed `.hud/objectives.md`: a header line `**Stance:** active|paused|maintenance ·
  **Priority:** high|normal|low` (absent priority is `normal`), then one `## <id>: <title>` section per Objective
  with ticket-style fields `**State:**` (required: `active|paused|done`) and optional `**Features:**`, `**Next:**`,
  `**Result:**`, `**Evidence:**`. IDs are short project-scoped slugs; a ticket links with `**Objective:** <id>`.
  The main session writes through one MCP operation that edits the file and records a receipt; hand edits still
  display but have no history. Receipts go to the monthly JSONL archive in HUD home beside the job archive, only for
  creation, state change, title (goal) revision and a new result. Owner requests stay `STATE` Waiting lines,
  opened and resolved through the same MCP operation, which adds a request ID and an optional Objective and
  records opened/resolved receipts. toktrack reads `.hud/objectives.md` and the receipts read-only. The request ID
  form on the Waiting line is the main session's choice when slicing M3.
- **D-2026-11-23-01** (§2.1.6): toktrack (the owner's usage tracker) becomes the place for model and project
  insight on HUD work. It reads HUD job facts read-only from the job archive and live job records and joins them
  to native sessions by session id; tokens and cost stay toktrack's. HUD therefore records each job's native
  session ids and its land repair causes (conflict, gate failure, flaky rerun) in the archive line, and keeps a
  job directory whose native session file exists nowhere else (headless pi) at least 7 days so toktrack can scan
  it. Not through the MCP. Model tests are tagged at `hud_create` (`experiment`, arm). Details:
  toktrack `.scratch/hud-insight/`, MyHUD `.scratch/toktrack-facts/`.
- **D-2026-11-23-03** (whole spec): Product pivot. HUD becomes the operational workbench: execution, load,
  Objectives and owner requests; toktrack does history and insights; Personal Standards holds knowledge and
  preferences. `docs/spec.md` is replaced by the merged draft (`tmp/tasks/spec-pivot/spec-merged.md`, from astra's
  draft plus the owner's four decisions): all display-side model text goes (the Decision API stays execution-only,
  reversing the 11-11 wish to keep card text); a minimal Objective record (ID, title, `active|paused|done`); owner
  requests without kinds, ordered waited-on first, then project priority, then age; no Insights page in HUD, main tabs
  Home, Project and Control with EXP folded into Control. The owner approved all 23 visible removals in the spec's
  checklist. The owner now approves milestone scope, value trade-offs, visible deletions and irreversible acts; the
  orchestrator owns slicing, order and ordinary acceptance (`docs/delegation.md` steps 2 and 6).
- **D-2026-11-23-02** (§2.1.2): The oracle may experiment but never changes the repository. It may build, test,
  benchmark and probe in a temp or job directory and on copies of the owner's data, and write a repository file
  only when the brief or an orchestrator answer names it. Still forbidden: changes to tracked files, the owner's
  configs, caches or state, or live processes; state-changing git; new dependencies, services or paid calls.
  This aligns `oracle.md` with the pi architect role ("experiments, not changes", 2026-11-11). Why: with
  `oracle.md`, a performance review refused to build or measure even when the main session authorised it in an
  answer.

## 2026-11-22

- **D-2026-11-22-01** (§2.1.6, §2.2.8): Reject self-graded outcomes; keep independent Decision API labels.
  A single `hud_report` writes report, optional one-line summary and file list, and done receipt. Reuse the
  signature-bound summary for result line, notices and `hud_read`, with model fallback for absent, stale
  or wrong-language summaries. No two-minute hold for settled results (qualifies D-2026-11-11-05).

The owner approved the lean spec and resolved the draft questions:

- **D-2026-11-22-02** (§2.2.2, §2.2.4, §2.2.5): Control is a main tab, not a Project page. Narrows the
  original Project hub scope (D-2026-11-12-04 and D-2026-11-14-04).
- **D-2026-11-22-03** (§2.2.9): Backup skills are listed in Help (`?`), not in a Skills tab. Drops the
  earlier setup wording (D-2026-11-17-12 and D-2026-11-17-14).
- **D-2026-11-22-04** (§2.1.1): Update the main-session inventory to match the real tools, including
  `hud_lease` and `hud_statusline`. No tool-count cap (D-2026-11-17-02 and D-2026-11-21-07).
- **D-2026-11-22-05** (§2.2.2, §2.2.4): The removal in D-2026-11-18-08 was of the panel-level Inbox.
  Project keeps Timeline (default), Board and Inbox (D-2026-11-20-06).
- **D-2026-11-22-06** (§5): Document MCP tasks only under MCP-ORCH, where D-2026-11-21-12 moved them.
- **D-2026-11-22-07** (§5): List 0.2.0 (MCP orchestration & Panel V2) as the current milestone. The ladder
  accepts concrete `0.x.y` IDs as well as `M`-prefixed IDs.
- **D-2026-11-22-08** (§2.1.6): Native pi gets the same worker tools, without a fixed count. Clarifies
  D-2026-11-21-03 after `hud_lease` was added.
- **D-2026-11-22-09** (§2.1.6): Per-response `changes`, `watcher_alive`, `hud_wait` and `hud watch` are for
  clients without MCP tasks. Declaring clients get task completions instead (D-2026-11-20-09 takes
  precedence over D-2026-11-14-03 and D-2026-11-18-03).
- **D-2026-11-22-10** (§2.1.5, §3): No general process-supervision platform. The per-job CLI supervisor
  and on-demand watcher are allowed (clarifies D-2026-11-10-03).
- **D-2026-11-22-11** (§2.2.3, §5): D-2026-11-20-04 wins: collect worker decisions without showing them.
  Drops the earlier display and title rules in D-2026-11-11-04 and D-2026-11-11-05.
- **D-2026-11-22-12** (§1, §2.1.3, §2.1.6, §2.2.1, §2.4): Antigravity joins the HUD's supported main
  sessions. Workers get the worker MCP with a shell done-command fallback. Deliver events through
  `PreInvocation` when working and type them into the prompt when idle. Use Antigravity's `statusLine`
  command. The `agy` extension may edit its client config reversibly (Antigravity adapter proposal 25).
- **D-2026-11-22-13** (§2.1.4): In single-job `hud_read`, `git_summary` includes files also changed in other managed worktrees of the same checkout (proposal 15 §6 defaults).
- **D-2026-11-22-14** (§2.1.3, §2.1.7, §2.2.3, §2.2.4, §2.2.8): Home progress (design docs/design/home-progress/,
  owner 2026-11-22): keep STATE `## Slices` plus `.scratch/` joined at read time (not one ledger); ticket
  working/try/done derived at read time from jobs, STATE, commits and accepted tries (no `land` op); a failed job
  leaves Home once superseded (retry, newer job on the same target, or landed), an unhandled one after 30 minutes;
  the Recommended AI paragraph stays but never shows once its inputs changed; the display model may translate
  waiting items, open worker questions and open ticket titles that are not in the panel language (original folded).
- **D-2026-11-22-15** (§2.1.3, §2.1.4, §2.2.6, §5 MCP-ORCH; workflow): Orchestrator load (docs/llm/orch-load-2026-11-22.md,
  owner 2026-11-22: all of A/B/C): the orchestrator hands chores to sonic/imp (integration in a separate worktree
  with test gate, lookups), `hud_read` defaults to a digest, task notices wait for HUD checks and get shorter,
  owner panel actions (answers, try marks, retry/land intents) reach MCP-task clients, batch forms for the
  mutating MCP tools; the watcher may reap worktrees whose commits were cherry-picked onto the base. Settled
  pre-0.2.0 STATE slices moved to docs/handoff/archive/. Behaviour changes approved with their cost and gain.
- **D-2026-11-22-16** (§2.1.5): Before job deletion, append facts only to a monthly archive; no report or brief text, no reader or archive expiry, and no change to job retention (proposal 14 §6 defaults).
- **D-2026-11-22-17** (§2.1.4; worker instructions; owner configs): imp load (docs/llm/imp-load-2026-11-22.md,
  owner 2026-11-22: accept the recommendations): replace the obsolete root `AGENTS.md` with a short worker entry
  and trim worker read lists; cap git self-checks to status/stat/check; targeted tests while iterating and one
  full run at the end (imp keeps its own full run; sonic still gates integration); no sleep polling; pi workers
  start without the MCP adapter when no MCP server is configured; a child sonic's report reaches imp as a push,
  no `timeout_s: 0` polling. imp model: finish the HOME-PROGRESS/ORCH-LEAN batch on astra, compare, then if the
  gap holds switch to sol-fast default with astra for complex slices picked by the main session (that changes
  the §2.1.4 no-override sentence; told to the owner first). CodeGraph removed from every harness (Claude,
  Codex, pi) and from worker instructions; code lookup is grep and read.
- **D-2026-11-22-18** (§2.1.4; worker instructions; owner configs): Non-imp workers (docs/llm/workers-load-2026-11-22.md,
  owner 2026-11-22: accept the recommendations, global not per project): Sonic auto-thinking on; sonic batches
  turns, ~20-turn soft budget, ≤60-line report, no hud_sonic of its own; callers give sonic narrow briefs; reviewer
  stays gpt-6.2-sol max and keeps context under 150k (file-by-file diffs, sonic lookups); oracle pinned to
  thinking high with a max preset and gets a sonic fact dossier first; CLI workers load only the HUD MCP plus
  role-named servers and get instructions as system prompt with short briefs inline. frontend-imp stays
  cli:claude claude-sonnet-5-5 xhigh (earlier neon dispatches were one-off mistakes).
- **D-2026-11-22-19** (§5 MCP-ORCH): Owner 2026-11-22 asked that the orchestrator stop hand-chaining dispatches. Instead of a
  general code mode, fixed HUD flows chain their listed steps and hand back once: land (gate in a fresh worktree,
  fast-forward, build, push, clean up, ticket and STATE line; failures go back to the source imp, at most two
  repairs) and scouted dispatch (a sonic fact dossier first, passed by from_jobs); a ticket queue that dispatches
  the next unblocked ticket comes after those two. Supersedes the §5 exclusion of `after` chaining for these
  flows only; general plan execution stays out.
- **D-2026-11-22-20** (§2.1.4): After the astra trial (docs/llm/imp-load-2026-11-22.md: astra ~$3.7/job vs sol-fast
  ~$0.9 at similar turns and wall time), imp's default preset returns to `fast` (gpt-6.2-sol-fast) and the main
  session passes `preset: astra` for hard slices (several modules, review fixes, design-heavy); the only standing
  exception to the no-override rule.
- **D-2026-11-22-21** (§2.1.2, §2.1.4, §2.2.4, §5; owner configs): After docs/llm/post-change-load-2026-11-22.md
  the owner accepted most recommendations: workers run targeted tests and the land gate runs test:mjs once; no ticket
  claim commits (live jobs count as claims) and `hud_tickets` lists ready tickets; a reload refreshes clients' tool
  lists; CLI workers get role text and brief in the first message; STATE.md keeps milestones while slice progress
  comes from tickets (one commit per land); repo-level Claude tool pruning. Sonic becomes a headless one-shot query
  role outside the herdr worker rules (no hud_ask, no continuation), its thinking choices gain `none`. Roles: imp
  stays pi gpt-6.2-sol-fast high with `astra` for hard slices (the neon trial ends), oracle moves to agy
  gemini-4-carbon-high and the main session may call it without per-job approval for milestone, architecture, design
  and optimization questions, frontend-imp stays claude-sonnet-5-5 xhigh, general runs on agy gemini-4-neon-high (pi general kept as a
  preset), reviewer on agy gemini-4-neon-xhigh (pi gpt-6.2-sol max kept as preset `sol`), and `pro`/`flow` become
  optional roles.
- **D-2026-11-22-23** (§2.1.6, §2.4): The owner wants a Claude Code mod so the workflow is not limited to MCP.
  First slice: main-session context slimming (compact HUD tool results and notices, merge duplicate events,
  route report reads through `hud_read`). Panel inside Claude Code and event wake come later. Installed as an
  `./install` extension like the others.
- **D-2026-11-22-24** (§2.2.9, §2.2.3): Owner after trying the title-less Home: Home rows show no model, effort or
  route marks; the role icon leads the row; no running glyph. Icons become a Nerd Font set (Font Awesome BMP
  glyphs, owner picked from a live render in MesloLGS NF) as the default, with `unicode` and `text` kept as
  fallbacks; emoji stays out (double width). Reverses the Nerd Font part of D-2026-11-11-06. Home's top line
  counts workers per role since the panel opened, whatever their state; no cross-session total.
- **D-2026-11-22-25** (§2.1.6): The owner approved four further Claude mod slices: mod-owned event wake, a band
  and toasts above the prompt, slash commands for owner actions, and mechanical convention rules as hooks. No
  panel inside Claude Code: it would add little over the herdr panel, which stays the panel for every client.
  Oracle designs the four slices before tickets are filed. Oracle's design (job j173e9f379178e359): the mod runs
  `hud watch --mod` on demand and, while it is live, owns wake for that session in place of MCP tasks (Claude
  cannot drop an engine task-notification row, so running both would always duplicate); HUD jobs then leave
  Claude's `/tasks` list and batch `hud_create({ jobs })` works again.
  Owner: an explicit `/land <job>` typed in Claude starts `hud_land` directly (no main-session turn); band
  buttons and `/retry` keep recording intent.
- **D-2026-11-22-26** (§2.1.1, §2.1.5, §2.1.6, §2.2): Three open reviews (fable, carbon, astra) agreed the land
  path is where the day goes. The owner approved all seven directions: install-wide `hud doctor` and
  `hud --version`; docs reflowed one sentence per line with zh synced per milestone; per-job usage and outcome
  in the archive with `hud stats`/`hud day`; compact results from the MCP for every client; a merge check at
  worker report time; fast project checks before a report settles; a land train sharing one gate; and an
  authorized ticket batch that lands clean settles and hands back at the first judgement point. The last two
  of these change the spec (checks may refuse a report; main does not decide each step inside an authorized
  batch); the spec lines change when those tickets are dispatched. Tickets: `.scratch/review-next/`.
- **D-2026-11-22-27** (§2.2.1, §2.2.3, §2.2.4, §2.2.6, §2.2.8, §2.2.9): After the open reviews the owner approved
  six trims, each listed with what disappears: Project keeps only the Inbox layout (Timeline and Board go);
  the per-slice try flow (y/n marks, model try briefs and steps, try detail, `m` land intent) shrinks to
  accept-all plus the main session's flagged items, since every try record was an accept and the main session
  now accepts; bars keep only `line` and `p10k` (six BAR-THEMES go; native covers only those two); the job
  `kind` label and Home's Recommended ranking go (outcome, question category, review severity and routing
  stay); Help drops the backup-skills list for `docs/optional-skills.md`; tickets become the only slice
  ledger and STATE keeps milestone, now, waiting and next. Each ticket updates its own spec lines.
  Tickets: `.scratch/trim/`.
- **D-2026-11-22-28** (§4): Owner after many Home and statusline rounds: what matters is not how complete the
  shown information is but showing the most important; attention is the scarcest resource. Most acceptance
  does not need the owner: only explicitly interactive behaviour suits owner acceptance, otherwise a model's
  live check does better. `owner_try` narrows accordingly in the convention.

## 2026-11-21

- **D-2026-11-22-29** (§2.1.2, §2.1.4): Owner, comparing imp models on landed astra tasks: `general` is the flexible
  seat, so it can borrow any role's instructions for one job (`instructions: "<role>"`), letting a model comparison
  or an owner-named model run with the implementer prompt without editing role files. `imp` still rejects
  placement options; its tier stays the MCP's routing.
- **D-2026-11-22-30** (§2.1.4): The owner runs several subscriptions side by side. `imp` gets a placement mode:
  `fixed` (one preset), `even` (rotate chosen presets by job count over the last day) or `auto` (routing). imp
  first, other roles later. Comparisons on landed astra jobs showed sol found the same root causes at about 40%
  of the cost, so tier is not model strength (astra is often unnecessary). After the neon and hydrogen runs (all
  four found both root causes; they differed in diff size and cost) the owner judged routing has no real judgement:
  `auto` stays as today's routing with no re-tuning, the owner configures placement, and `even` balances quota.
- **D-2026-11-21-01** (§2.1.2): Skip pre-input launch failures for that dispatch; report the places tried.
- **D-2026-11-21-02** (§2.1.2): Grok paused; switch off `grok` and `xai`, remove Grok `imp` presets.
  The shipped `imp` combinations include Antigravity Hydrogen at high.
- **D-2026-11-21-03** (§2.1.6): Move job protocol out of worker prompts into HUD. The dedicated worker MCP
  gets job from environment; pi gets "the same four tools" natively, and the worker list includes leases once
  available. Scripts are fallback only. D-2026-11-22-01 adds report fields; D-2026-11-22-08 removes the count.
- **D-2026-11-21-04** (§2.1.4): HUD owns launch parameters; check model facts before opening tabs, map to
  supported thinking and report the level used. Pre-start failure closes the tab and names the real cause.
- **D-2026-11-21-05** (§2.1.4): Sonic uses role default `high`, not caller choice. Decision API auto-pick
  `low`/`high`/`max` is optional and off by default: the marginal gain does not justify changing model
  behaviour; sonic tasks are simple. Supersedes same-day caller selection and default high with no HUD
  auto-pick (`bdfcf3a0`, `605c908d`).
- **D-2026-11-21-06** (§2.1.5, §5): Closed-job `hud_send` automatically creates a repair job referencing old
  brief and report. Derive create/send idempotency keys when omitted. Builds on D-2026-11-17-08.
- **D-2026-11-21-07** (§2.1.1, §2.1.6, §5): Named exclusive leases before brief-named shared resources;
  release when the holder ends, no resident process. See D-2026-11-22-04 and D-2026-11-22-08 for the
  updated main and native worker tool inventories.
- **D-2026-11-21-08** (§2.1.6, §5): Optional check commands run by HUD after explicit turn completion,
  attached to the report signature. They cannot settle, accept or fail jobs.
- **D-2026-11-21-09** (§2.1.6, §5): Scope jobs to project root, adopt after pane disappears. Choice B on
  restart: recovery stays manual; herdr resume loses HUD bindings, and HUD does not relaunch.
- **D-2026-11-21-10** (§2.3.1, §5): Optional standing `.hud/brief.md` in set-up projects; reference it after
  the task in each brief.
- **D-2026-11-21-11** (§5): Accept MCP-ORCH from oracle job `j61e7649cba37181c`, summarized in
  `.scratch/mcp-orch/`. Milestone follows WORKER-MCP; see §5 for ordered scope and non-goals. Done is a real
  owner project day compared using the same counts as the 2026-11-21 study.
- **D-2026-11-21-12** (§5): Pull MCP tasks forward from M5. D-2026-11-22-06 removes the duplicate text.

## 2026-11-20

- **D-2026-11-20-01** (§2.2.2, §2.2.5): Make Control a main tab alongside Home, Project and experimental EXP
  (see D-2026-11-22-02). Control presents project roles, attention, usage and files, with shared harness
  switches and direct preset/chain editing. See `docs/design/control-tab/design.md`, `docs/design/control-tab/index.html`,
  `.scratch/control-tab/`. Project layouts apply only to Project pages.
- **D-2026-11-20-02** (§2.2.5): Pi model discovery on demand; terminal picker, all enabled providers, local
  model facts. UX-PASS: quick path via `m` or click, in-pane, ranked search with pins; single-model edits save
  immediately. See `docs/design/model-picker/index.html`, `.scratch/model-picker/`, `docs/design/ux-pass/`,
  `.scratch/ux-pass/`.
- **D-2026-11-20-03** (§2.1.7, §2.3.2): Adapted `to-tickets` moved from installed skill to `hud_tickets`,
  the sole workflow exception. Every client uses shipped method/template; no convention additions. Main
  drafts tickets. Local `add`/`update`, `sync` for the mirror; remove old Claude, Codex and pi skill links.
  Supersedes per-client skill delivery, not the method.
- **D-2026-11-20-04** (§2.2.3, §5): Keep collecting worker decisions for the owner but no longer show them.
  Default to seeing, trying and accepting tasks (milestones/features), with a setting for slices/tickets.
  Supersedes the older hide/reveal and title rules, as confirmed in D-2026-11-22-11.
- **D-2026-11-20-05** (§2.2.4): Resolve `(waits on ...)` in display and counts without a STATE edit when all
  dependencies finish. A to-try slice is never also a waiting item.
- **D-2026-11-20-06** (§2.2.2, §2.2.4): Project Timeline (default), Board and Inbox in Classic and Split;
  PROJECT-UX B/C in `docs/design/project-ux/` and `.scratch/project-layouts/spec.md`. Arrangement only;
  counts, keys, rows, cuts, words, Home and Tickets unchanged. See D-2026-11-22-05 for Inbox scope.
- **D-2026-11-20-07** (§2.2.7): Opt-in EXP collects only when on. Codex native line alongside tmux, pi
  subscription proxy and machine-wide API grant ledgers. UX-PASS proxy uses Claude quota style plus source
  and `≈`. No resident refresh or billing/requests integration; zero is not blocking. See
  `docs/design/exp-usage-plan.md`, `.scratch/exp/`.
- **D-2026-11-20-08** (§2.3.1): Allow project CLI routing like owner chains (agent/model/thinking, no args).
  Worker customization remains pi-only.
- **D-2026-11-20-09** (§5): MCP tasks for declaring clients (then Claude Code): a moderate gain over
  `hud watch` plus Monitor, no re-arm and fewer wake-ups. One task per turn, ends at report/question, result
  state/path/summary is not a read, cancel closes job. Replaces wait/watch/changes/watcher-alive for those
  clients (see D-2026-11-22-09); first verify wake, cancel and `/tasks`. Moved from M5 by D-2026-11-21-12.
- **D-2026-11-20-10** (§2.2.2): UX-PASS mouse everywhere: select on first click, Enter on second, scroll by
  wheel, set model on picker row click.

## 2026-11-19

- **D-2026-11-19-01** (§2.1.5): Explicit current-turn done receipt with a fresh report signature, or pi native
  settlement plus changed report. Invalidate on new turn or rewritten report, not screen or idle. Valid
  completion clears the live-child settlement block; close reaps proven descendants only.
- **D-2026-11-19-02** (§2.2.4): Ledger text is written for agents. The list row shows the ID and first
  sentence of the to-try brief from D-2026-11-18-07. The preview or expanded row shows the full brief and
  steps, with ledger text folded below. If no brief exists yet, show the full original text wrapped.
- **D-2026-11-19-03** (§2.2.2, §2.2.6): Arrow keys, Tab or clicks switch tabs, not numbers. Split adjusts
  only with `=` / `-`, no divider drag.

## 2026-11-18

- **D-2026-11-18-01** (§2.1.2): One-job preset override leaves role file intact. Quota reset is parsed,
  with an hour if no window is named. Refines D-2026-11-14-01 and D-2026-11-17-04.
- **D-2026-11-18-02** (§2.1.3): CLI trust preflight before opening tab; concurrent per-job launches so
  other jobs and answers are not held up. Refines D-2026-11-13-01.
- **D-2026-11-18-03** (§2.1.4, §2.1.6): Add context files and prior-job inputs without main-context round
  trip, clean worktree isolation with read summary and conservative reap, multi-job wait and bounded peek.
- **D-2026-11-18-04** (§2.1.5): Known-launched MCP servers (`npm exec`, `npx`, `uvx`) do not count as live
  turn children even if startup ends after first input. Refines D-2026-11-17-05.
- **D-2026-11-18-05** (§2.1.5): Intentional stop wins tab-close race; retry failed cleanup. Pre-input
  continuation refusal starts no working turn.
- **D-2026-11-18-06** (§2.1.6): Pi native session message queue, not editor typing. No typing while native
  or watched delivery is active.
- **D-2026-11-18-07** (§2.2.4): Batch trial marks into one record/line. Never cut what the owner tries to a
  name; show whole wrapped waiting text. A model writes a short brief explaining what changed in plain
  words, and steps for trying it, from the ledger line, ticket and commits. With the model off, show the
  original text. Only board model use. D-2026-11-19-02 changes how the brief is shown.
- **D-2026-11-18-08** (§2.2.2): Owner tried both and kept Split. "Inbox is deleted; Classic stays the
  default" (panel-v8 decision; panel-level Inbox scope confirmed in D-2026-11-22-05).
- **D-2026-11-18-09** (§2.2.2, §2.2.4–§2.2.6): Owner job focus/answer/reap micro-actions without briefing
  or chaining. V2 adds Split/preview cues, filter, sparklines, progress/sonic trees, safe numstat, Control
  quota/spend/health, and self-contained offline HTML board export.

## 2026-11-17

- **D-2026-11-17-01** (preamble): Only the owner decides the spec; tell the owner change and reason before
  editing. Boundary for briefs, answers and reviews over concept and older decisions.
- **D-2026-11-17-02** (§2.1.1): One MCP across all three main sessions. Opening tool inventory is not a
  cap; add a tool when clearer. See D-2026-11-22-04 for the updated inventory.
- **D-2026-11-17-03** (§2.1.2): Merge architect into oracle, turning former setups into presets and
  retaining create alias unless a file defines `architect`. Strongest-model read-only seat beyond design.
- **D-2026-11-17-04** (§2.1.2, §2.2.5): Apply a whole named chain at once, not place by place, and show the
  current preset. Later one-job override D-2026-11-18-01.
- **D-2026-11-17-05** (§2.1.5): A live turn child proves work. After two live Antigravity runs: background
  and daemon commands are its descendants while herdr can look idle. Session-long helpers do not count,
  otherwise Claude and Codex workers would never close. Later launcher and done-receipt refinements in
  D-2026-11-18-04 and D-2026-11-19-01.
- **D-2026-11-17-06** (§2.1.6): WORKER-UNIFY: neutral workers, one text across harnesses; only sonic may be
  started by workers, for useful simple fully specified tasks, with report collection.
- **D-2026-11-17-07** (§2.1.7): Short replace-whole dispatch convention, mechanics only. Methods are
  on-demand skills, optionally uninstalled; `hud_roster` returns current roles/convention.
- **D-2026-11-17-08** (§2.1.5): Close a settled worker as soon as main reads its report; an unread report
  keeps it until the idle deadline. Repair after closure is a new job; D-2026-11-21-06 adds automatic creation.
- **D-2026-11-17-09** (§2.2.1, §2.2.2): One standalone herdr sidebar via `/hud`. Retire Codex tmux panel,
  F12/Shift-F12, prefix keys and setting, gutter focus lock; keep tmux bar. Extend pi's output tokens/s to
  Claude and Codex.
- **D-2026-11-17-10** (§2.2.3): Include waiting items in Home question count; idle Home adds waiting items
  and newest landed slices above progress.
- **D-2026-11-17-11** (§2.2.4): To-try `y`/`n` records only in HUD home; main hears and edits STATE.
- **D-2026-11-17-12** (§2.2.2, §2.2.9): First a standalone Skills tab, then Help (`?`) the same day. That
  left Home and Project as the only main tabs until Control and EXP joined in D-2026-11-20-01. Wrap the
  full localized catalog description in the 40-column panel; display only. D-2026-11-22-03 drops the
  stale Skills tab wording from setup.
- **D-2026-11-17-13** (§2.2.2): PANEL-REDESIGN: Classic and Split (panel-v8 option 2). Split only departs
  from the Home/Project layout rules where the notes say so; never hide owner needs. See D-2026-11-18-08.
- **D-2026-11-17-14** (§2.3.2, §2.2.9): Second decision supersedes the same day's adapted-skills and
  MATT-PARADIGM decisions. Use HUD delegation, `to-tickets` slicing and one review per milestone. Turn
  off upstream plugin; keep adapted and verbatim backup collection inactive with upstream commit IDs, no
  tracking. Install `hud-handoff` beside HUD delegate/setup in all three. Later D-2026-11-20-03 moves
  `to-tickets` to MCP. D-2026-11-22-03 confirms Help for the catalog.
- **D-2026-11-17-15** (§2.3.3): Sync GitHub parent/sub-issues one way via `gh` to Project-format `.scratch/`
  for panel and workers; only the sync tool writes the mirror. Sync after each tracker write, no polling.

## 2026-11-16

- **D-2026-11-16-01** (§2.1.2): Ship `general`, global ad-hoc role with brief-defined work and per-job model.

## 2026-11-14

- **D-2026-11-14-01** (§2.1.2): Logical roles, ordered places with owner control and single-job harness choice.
  No per-harness/site names. `bro`, not Jev; distinct web `pro` seat. See D-2026-11-18-01 for refinements.
- **D-2026-11-14-02** (§2.1.5, §3): Exception to main deciding next steps: a quiet CLI job with no report
  past idle grace gets one Decision API choice, with confidence, key and error fallback. The fail choice
  requires a quoted quota/rate-limit message from the worker's screen. Only facts end a CLI job. No
  live-worker quit/failure from screen status, absent report or dead supervisor. See D-2026-11-22-10.
- **D-2026-11-14-03** (§2.1.6): Whatever the panel shows about a job reaches the dispatching session; panel
  and MCP share one reader. Return failure, response changes and watcher signal; command-watch lines and
  silent Codex queue. Later pi delivery in D-2026-11-18-06; task-client scope in D-2026-11-22-09.
- **D-2026-11-14-04** (§2.2.2, §2.2.4, §2.2.5): Project hub with per-page summaries originally including
  Control; project switcher with Home remaining local. PROJECT-UX A: Timeline Now/Latest, last seven days,
  ticket lanes. Control opens on attention and next place, healthy roles folded (`48002b18:docs/spec.md`).
  D-2026-11-22-02 confirms Control is not a Project page.
- **D-2026-11-14-05** (§5): 0.1.3 Project hub (`.scratch/project-hub/spec.md`); 0.1.4 roles apart from harnesses
  (`.scratch/role-bind/spec.md`).

## 2026-11-13

- **D-2026-11-13-01** (§2.1.3): Official interactive CLIs use herdr, model/effort/bypass only, preserve
  CLI config/session store. `hud trust <dir>` alone writes owner-chosen trust after backup under `$HUD_HOME`.
  Trust preflight and concurrency refined by D-2026-11-18-02.
- **D-2026-11-13-02** (§2.3.1): Conversational `hud-setup` modeled on claude-hud, explicit owner setup in
  `projects.json` before `.hud/` activates. Committed project roles; pi-only customization. Later CLI
  routing D-2026-11-20-08.
- **D-2026-11-13-03** (§5): 0.1.1 CLI workers/`hud trust`; 0.1.2 `hud setup` (`.scratch/hud-setup/spec.md`).
  Later D-2026-11-14-05; D-2026-11-22-07 adds 0.2.0 and version IDs in the ladder.
- **D-2026-11-13-04** (§2.4; *recorded*): One-command install/uninstall, core plus chosen extensions, using
  client registration commands where available.

## 2026-11-12

- **D-2026-11-12-01** (§2.2.1): Keep pi ribbon location and other extension statuses. Add BAR-THEMES on
  three bars plus ribbon, with unchanged default and one two-row opt-in (Stacked).
- **D-2026-11-12-02** (§2.2.3, §2.2.8): Decision API display labels only; Settings default OpenAI; no consent
  or authority layer. Default or model-ranked Recommended Home, never hide owner needs.
- **D-2026-11-12-03** (§2.2.3, §2.2.8): Native subagents from transcripts get Home lanes, nesting and model
  summary under the master switch. Drop agent log, card label and card summary settings.
- **D-2026-11-12-04** (§2.2.2–§2.2.5): Project at a glance: control plane (roles/models, convention source,
  key and browser availability), tree, docs, progress and tickets. STATE conventions, compact Home
  progress with card priority, and Control assignments/files with editor open. D-2026-11-22-02 separates
  Control from the Project hub.
- **D-2026-11-12-05** (§5): M4 follows open items without waiting on Matt's skills. Tickets stay empty until
  a later `to-tickets` slice. Freeze M4 at review, fixes, three last slices (panel self-reload after a new
  build, Settings model calls per feature, one test snapshot-update command), and release. New ideas go to
  M5 candidates, not M4.
- **D-2026-11-12-06** (§2.2.9): Changes keeps only Git/worktree summary, no file lists, diffs or previews.
- **D-2026-11-12-07** (§5; *recorded*): Unscheduled M5 retention, tail-first transcript on open and Advanced
  folding candidates, selected by the owner.

## 2026-11-11

- **D-2026-11-11-01** (§2.1.2, §3): Jev/Decision API is structured decision output, not browser work.
  Browser tasks use the shared browser; execution remains on existing runtimes.
- **D-2026-11-11-02** (§2.1.4): Single-job model/thinking override, named pi switches and raw extra pi args.
- **D-2026-11-11-03** (§2.1.5, §4): HUD, not main, starts and closes workers; `hud_close` closes early.
  Watcher starts on demand, listens to job-file/herdr events and exits after reaping the last open job.
- **D-2026-11-11-04** (§2.2.1–§2.2.3): Merge Home and Work, owner needs before package lanes. Hide finished
  jobs and older decisions after a short time; `a` reveals in place. D-2026-11-22-11 supersedes this for
  decisions only. Bottom bars always on and side panel only with `/hud`, delegation tools registered both ways.
- **D-2026-11-11-05** (§2.2.3, §2.2.8, §5): AI-THIN: small external model with owner's keys, job files in and
  display text out. Originally: decision titles ≤8 words from question and answer saying what was decided,
  and one sentence each on card, decision and result lines. D-2026-11-22-11 drops the decision display rules.
  Try real owner jobs and keep keywords scannable. Remove consent/authority (`src/core/materials`),
  "Job consent denied",
  progress only used by removed facade jobs, and text in hidden views (main recap, approval words, change
  summary, session title, `S` overview). Keep native-card text for NATIVE-TREE. Later visibility change
  D-2026-11-20-04 and worker summary/cadence change D-2026-11-22-01.
- **D-2026-11-11-06** (§2.2.9, §5): Keep Inspector (`v`), Settings and Help in Home's look. Delete old
  Timeline, Activity hub, Summary and diagnostics except model-call count in Settings → LLM. Remove old
  Agents pane after NATIVE-TREE; separate cleanup after ONE-PAGE. Drop Settings panel picture, Look presets,
  Nerd Font and emoji sets, motion switch, stack/tabs layouts, foot status card and rows only they used.
  Changes narrowed in D-2026-11-12-06.
- **D-2026-11-11-07** (§5; *recorded*): M2 right after M1 deletes R6b slice L, old role facade and its
  identity/release checks (replaced by the thin layer), old hud-mcp default managed surface and role-main,
  and their tests. M3 adds browser tasks and oracle.
- **D-2026-11-11-08** (§2.2.3; *recorded*): Optional package label from `hud_create`, else the brief title.
  Group lanes for display only; MCP does not interpret the label (`b94b5f00:docs/spec.md`).

## 2026-11-10

- **D-2026-11-10-01** (§2.1.1, §3, §5): Thin HUD, unbundled pi-roles; no upstream tracking for ours (ported
  claude-hud statusline, p10k-style footer). M1: repo `./install` core + Claude/pi/Codex, `hud uninstall`,
  MCP and skill registered in all three, `hud panel`, six tools for imp/reviewer/sonic via herdr, Claude
  parity and pi replacing p10k-footer. Owner installs and uses it.
- **D-2026-11-10-02** (preamble, §1; *recorded*): Original owner-draft date. One Linux/WSL user in herdr,
  one HUD across three clients, one boundary above concept and older decisions.
- **D-2026-11-10-03** (§3; *recorded*): No own execution platform, automation engine, adversarial/multi-user
  security, transactional installer, vendor pins, native Windows, publishing to npm or cross-machine use.
  D-2026-11-22-10 clarifies the scope of the process-supervision non-goal.
- **D-2026-11-10-04** (§4; *recorded*): Local owner trust, guard data/config loss and untrusted repositories
  only. Simplicity; no new guard/option/abstraction without a reason. Match prior speed; done is usable.
- **D-2026-11-10-05** (§6; *recorded*): Brief limits and milestone review. Owner trial is main review.
