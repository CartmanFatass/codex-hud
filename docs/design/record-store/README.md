# Record store: Objectives and owner requests as typed data, progress read from landings

Settled 2026-11-28 (owner decision; design by oracle j8103926f6e85e80e against b84743c2). Tickets: record-store/01-07.
The two records HUD parsed out of Markdown, `.hud/objectives.md` and the `## Waiting for the owner` bullets in
STATE.md, move to one typed file per project. Worker reports, the spec, the standing brief and the prose parts of
STATE.md (Now, Later, Next) stay Markdown.

Why the format alone is not the goal: on 2026-11-28 MyHUD's own `herdr-fork` Objective still said "build the fork"
two days after the install. A JSON field saying the same would be just as wrong. So each Objective is split into
what main declares and what HUD observes, and a later landing is shown beside the declaration it may have overtaken.
A landing proves work landed; it does not prove an install succeeded or a deferral was lifted. Main still records
those.

## 1. Store and schema

One committed `.hud/objectives.json` per registered project: project stance and priority, Objectives, and unresolved
owner requests. One file gives `request(objective)` one validation and write boundary and one bounded read. A file
with only requests, or only a stance, is valid: presence of the file does not mean an Objective exists.

```ts
type Instant = string;            // canonical UTC ISO with milliseconds and Z
type Day = string;                // real YYYY-MM-DD; import only
type DeclaredText = { text: string; written_at?: Instant };

interface ObjectiveV1 {
  id: string;                     // existing ^[a-z0-9-]+$
  title: string;
  state: 'active' | 'paused' | 'done';
  next?: DeclaredText;
  result?: DeclaredText;
  evidence: string[];
  features: string[];
  declared_at?: Instant;          // last change to this declaration, not last activity
}
interface OwnerRequestV1 {
  id: string;                     // r<decimal>, project-scoped
  text: string;                   // the sentence including continuation text
  objective?: string;
  work_waits: boolean;
  waits_on: string[];             // canonical feature/NN
  opened_at?: Instant | Day;      // omitted = undated
}
interface ObjectiveDocV1 {
  version: 1;
  stance?: 'active' | 'paused' | 'maintenance';
  priority?: 'high' | 'normal' | 'low';
  last_request_no: number;        // monotone, also after resolve
  objectives: ObjectiveV1[];
  requests: OwnerRequestV1[];
}
```

- Key order as above; UTF-8, two spaces, LF, final newline; at most 65,536 bytes read or written. On overflow refuse
  before changing anything; never truncate, shard or evict. Array order is preserved; creations append, edits
  replace in place.
- Mapping from Markdown: header -> `stance`/`priority` (absent stays unknown/normal); heading -> `id`, `title`;
  State -> `state`; non-empty Next/Result -> `text`; Evidence and Features -> ordered arrays. Request `[rN]` -> `id`;
  date -> `opened_at` at its original precision; `(objective id)` -> `objective`; `(work waits)` -> `work_waits`;
  `(waits on ...)` -> `waits_on`. A marker or date that cannot be separated unambiguously is a migration diagnostic,
  not a guess. A linked feature that is missing is missing evidence, not a reason to drop the link.
- Only unresolved requests are stored. `resolve`/`withdraw` removes the row; the receipt holds who, when and the
  note. A request whose dependencies have settled is hidden at read time, not resolved: no write, no receipt. No
  request kinds. Caller and session IDs are not copied into Git.
- One strict v1 codec for every writer and bounded reader: types, IDs and uniqueness, dates, Objective references,
  sequence >= every allocated ID, unknown keys or version, byte length. Reject non-regular files, symlinks and invalid
  UTF-8. Invalid is a different result from absent; an unreadable document is never replaced by an empty one. No
  schema registry.

## 2. Writers and receipts

- `hud_objective` keeps `project`, `set`, `request`, `resolve`. `request` gains typed `waits_on: string[]`; `waits`
  maps to `work_waits`. Omitted = untouched, empty string or array = clear. Old suffix-style text markers are rejected
  with a message naming the field. Request text is data, not a second grammar.
- One UTC `at` per edit. `declared_at` is stamped on a real declaration edit; a field's `written_at` only when that
  text changes. A mechanical link edit, a request or a landing never refreshes `next` or `result`. An identical `set`
  stays a no-op. `set` takes `confirm: ['next' | 'result', ...]` to affirm a still-correct sentence: it stamps the
  named fields and writes no result receipt. Only main or the owner affirms; a collector never does.
- Request IDs: `r${++last_request_no}` under the lock. Bootstrap once from the highest ID in the project's request
  receipts (closed ones included), STATE and imported rows. Never reset on an empty list.
- Receipts stay as they are: `events/YYYY-MM.jsonl`, v1 payloads, one per material call with priority
  `created > state > title > result`; request `opened/resolved/withdrawn`. No receipt for migration, a read,
  automatic clearance or a confirmation. The failure contract stays: validate the event destination first, publish
  atomically, append once; an append that fails after publication is reported as partial success.
- "Only through the MCP" means one mutation implementation. `hud_tickets add` and archive moves keep maintaining
  feature links by calling the same typed link planner inside their own operation; no recursive MCP call. The
  migration command is a front end to the same codec and publisher. No worker, display, watcher or toktrack writer.

## 3. Commits, hand edits and land

- Writes go to the registered main root, also when called from a worktree. Lock order `tickets -> objective`; load
  the latest document, validate, temp + rename, record the SHA-256 in the existing private `ticket-writes.json` under
  a new reserved key (`@objectives-json`; the existing `@objectives` digest means the Markdown file and is never
  reinterpreted). No checkout lease and no commit per edit.
- The whole-document serializer refuses to rewrite an Objective path that is dirty without a matching digest,
  staged, deleted, hidden or ignored, and tells main to commit or revert it. A valid hand edit is displayed, gets no
  measured history and is never swept.
- `hud tickets commit` and the post-fast-forward amend sweep matching bytes as for tickets. No `hud objectives
  commit`. Land order stays: land-queue -> checkout lease -> tickets -> objective.
- `land-runner.ts`: add the exact JSON path to the metadata paths; keep the legacy exemptions during the bridge.
  Gate-neutral is not permission for worker edits: extend the protected ticket diff, history and train checks to the
  Objective path, including touch-then-revert. Because a candidate can then never carry an Objective JSON diff, the
  incoming-Objective blob special case is not ported to JSON; it stays for the legacy path while the bridge lasts.
- Archive moves still plan source, shard, rewritten references and the Objective link together from the latest
  locked bytes and commit them as one unit; a typed link patch preserves requests, the counter and every other field.

## 4. Readers and derived facts

One projection, not one parser per surface: the project collector returns the record source and status, the
declarations, the waiting list and `factsByObjective[id]`, derived after the ticket rollup on the collection tick.
Renderers get immutable values and never reopen the store.

| Fact | Rule |
|---|---|
| Linked progress | From the declared feature slugs only (archive shards included when linked; no prefix or title matching). Each feature contributes its tickets' effective states. Keep `done / non-dropped tickets`; a pending try is not done. No links -> no fraction; a missing or partial feature -> no complete aggregate. A feature on two Objectives is not summed across them. |
| Latest landing | The newest valid `landing.at` among linked tickets' real landing records, ties by canonical ref. Excludes bare done/wontfix, ticks, job completion and commit times. A SHA is not required. Partial coverage is labelled "latest observed"; a legacy-imported time is shown as imported and is not used as proof of before/after. |
| Last observed activity | With its source: the newest of the declaration stamps, this Objective's dated receipts, linked tickets' `updated_at` and landing times, linked request openings, and start/settle of explicitly attributed jobs in the existing window. Undated stays unknown. Neither the last project commit nor the JSON file's mtime dates an Objective. |
| Stale, per field | For a present `next` or `result` with `written_at = W`: possibly stale iff a trustworthy linked landing has `at > W` (equal is not later). No such landing and incomplete dates or coverage -> unknown, never "current"; an undated import with a landing says "undated, compare with landing". Complete coverage and nothing newer -> no mark. No elapsed-days threshold, no prose parsing, no model, no write-back. |

- Where the mark shows: Home, a small "check next/result" cue on the affected goal or result; Project, on the
  Objective row and beside the specific field in the detail, with the latest observed ref and time; `hud board`, a
  new escaped static Objectives section. The mark never enters "Needs you", owner counts, ranking or any execution
  decision.
- Requests: the same list in every scope. Hide a request only when `waits_on` is non-empty and every ref is known
  settled (never "feature missing = settled"). `work_waits` alone drives rank and blocking. Order: work waits ->
  owner priority across projects -> oldest known opening -> input order; undated last at equal rank. Navigation is
  keyed by `(root, id)`. Projects with no Objectives still show STATE Now/Next as handoff notes; test
  `objectives.length === 0`, not the file's absence.
- Cost: one cached bounded decode per root, keyed by dev/ino/size/mtime/ctime and re-stat on collection, not per
  row. Reuse `ticketStoreFor(root).scan()` and build feature aggregates once per rollup. Extend the bounded
  result-receipt index for dated activity. The light overview and the band need requests and dependency settlement,
  not Objective history. Paint does no filesystem, Git or model work. A source failure shows a diagnostic or a
  qualified last sample, never a zero owner count.

Consumers to change, by slice:

- Requests and portfolio: `collectors/project-board`, `home-portfolio`, `project-visits`, `panel/controller`,
  `render/request-area`, `work-view`, `project-view`, `inbox-project`.
- Ambient: `cli/watch-band`, `cli/watch`, `integrations/claude-mod/hooks/band.tsx`, `runtime/sidebar`,
  `collectors/sidebar-projection`. Freshness follows the request ID, not its prose. No new watcher.
- Objective UI: `render/home-view`, `project-objectives`, `objective-detail`, `work-view`; `cli/board` and
  `render/html-board` for the export.
- Tickets and execution: `mcp/ticket-store-ops` (add links, update does not), `local-tickets`, `tickets/archive`,
  `tickets/migrate`, `local-schedule`, `unattended/control`, `unattended/service`, `ticket-queue`,
  `ticket-queue-step` (stamps and filename watch filters).
- Job stamping keeps the stored `{id, title}`: `local-tickets`, `dispatch/orchestrator`, `roles/job-archive`,
  `collectors/thin-jobs`, `job-stats`. No restamp or backfill.
- toktrack (separate repository and release): `src/services/hud_models/project_status.rs` reads
  `stance` and `objectives[].{id, state, next.text, result.text}` with its own serde types, JSON first, legacy only
  when the JSON is absent, full file up to 64 KiB; it ignores requests and never uses the JSON mtime as a result
  time. Source captions in `src/tui/widgets/project_context.rs` and `assets/web/pages/projects.js` follow.

## 5. Migration and the end of the fallback

1. Dual read, single write target. `hud objectives migrate --cwd DIR` previews; `--apply` converts that one
   registered project. Nothing converts at startup, in paint, on land or in bulk. Missing JSON with legacy files:
   the old display stays read-only and writes that would change legacy records answer "migrate first". No legacy
   material: the first MCP write creates v1. Invalid or future JSON never falls back to the old board.
2. Preflight reads the whole Objective file and both STATE candidates and accounts for every non-format byte in the
   regions it will delete. Missing request IDs are assigned in file order after reserving existing ones. It compares
   the decoded round trip and the old and new projections (ranking, dependencies, notes) and checks that every byte
   outside the removed section is unchanged. A result's `written_at` comes only from an exact matching receipt;
   otherwise dates stay unknown. No migration-time or mtime substitutes, no synthetic receipts.
3. It refuses before any write on: unreadable, oversize or symlinked input; malformed or duplicate IDs, headers or
   fields; unknown fields, comments or free prose inside a deletion span; ambiguous markers or dates; unusable
   links; duplicate Waiting sections; anything unaccounted for. It shows path, line and remedy. Explanatory prose in
   a Waiting section (MyHUD has some) is moved to handoff notes by main first or explicitly removed; it is never
   imported as a request or dropped silently.
4. Apply at a quiet moment with the toktrack reader deployed: drain pending `@objectives` writes, require clean
   tracked inputs, take checkout lease -> tickets -> objective, re-check HEAD and source bytes, publish and verify
   the JSON, then remove the old Objective file and the exact Waiting span, and commit only those paths as one
   migration commit. Keep the pre-write bytes for rollback. Re-running on a migrated project is a no-op. A Waiting
   section added later to a migrated project raises a diagnostic pointing at the typed operation.
5. Exit gate: preview each of the owner's registered projects, resolve refusals, compare requests, goals, progress
   and STATE-only handoff on Home, Project, band, export and toktrack on copies, then apply one project at a time
   with authorization. When all are verified and the clients updated, delete the runtime Markdown parsing and the
   legacy writer and land branches. Keep the one-shot importer and the "migrate first" diagnostic. STATE Now/Next and
   the legacy try ledger keep their parsers: they serve a different purpose.

## 6. Spec and documents

Only the owner changes `docs/spec.md`; these sentences change at cutover (record-store/07), not in a worker diff.

- §2.2 Project: "one short project-owned record of intent under `.hud/`" becomes declared Objectives and open
  owner requests kept through the MCP in one committed `.hud/objectives.json`. The optional fields become
  declarations (result sentence, evidence links, next step, linked features), followed by: HUD derives linked-feature
  progress, the latest recorded landing and last observed activity, stores none of them, and marks a next step or
  result declared before a later linked landing as possibly stale on Home, Project and export. "File syntax:
  D-2026-11-23-04" points at the superseding decision.
- §2.2: "Keep explicitly flagged `STATE` waiting items ..." becomes "Keep explicit owner requests in the typed
  project record, not on tickets or in STATE." "Where no Objective record exists" becomes "Where no Objective is
  declared". The `(waits on ...)` sentence becomes "An owner request with explicit ticket dependencies clears from
  view when all those tickets are done or dropped."
- §2.3: only the toktrack sentence names the file: "the Objectives in a registered project's `.hud/objectives.json`".
- Decisions log: a new decision supersedes D-2026-11-23-04; history is not rewritten.
- Active instructions updated with the slices that change behaviour: `docs/delegation.md`, `docs/ARCHITECTURE.md`,
  `docs/reference.md` and its translation, `packages/hud-mcp/hud-convention.md`,
  `integrations/claude-mod/hooks/short-convention.ts`, `integrations/tickets/method.md`, CLI and tool help.

## 7. Slices

| Ticket | Deliverable | Depends |
|---|---|---|
| 01 v1 read/write contract | Codec, typed/legacy/absent/invalid reader, `hud_objective` on v1, stamps and `confirm`, IDs, digest key, legacy writes fenced | first |
| 02 ticket lifecycle and publish fence | Typed link planner in add/archive, worker JSON edits rejected at land, metadata path, unattended and queue stamps and watches | 01, land-lock/03; the only slice editing `land-runner.ts` |
| 03 one request list everywhere | Collector projection, dependency hide, ordering; Home, Project, band, sidebar, board | 01 |
| 04 observed Objective facts | Shared aggregate, per-field stale mark, Home/Project/detail and export section | 01, 03 |
| 05 safe migrator | Preview and apply for one root, refusals, path-only commit | 01 |
| 06 toktrack JSON reader | Independent Rust reader and captions, released before retirement | schema from 01; separate repository |
| 07 cutover and retirement | Runbook, fixtures to JSON, runtime Markdown parsing removed after the exit gate | 02-06, owner sign-off on spec text and removals |

After 01, slices 02, 03, 05 and 06 touch disjoint paths; 04 follows 03.

## 8. Limits and non-goals

- A later landing is a reason to check the words, not proof they are wrong; the absence of a mark is never shown as
  "verified current". Main reviews the legacy `next` fields at cutover and does not back-date them.
- Not built: a history database, Git mining to date declarations, copying job status, a background auto-editor, an
  owner reminder engine, a generated STATE mirror, archive rewrites, worker report conversion, a migration framework,
  a transactional event outbox.
