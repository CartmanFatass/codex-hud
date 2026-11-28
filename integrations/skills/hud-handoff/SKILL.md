---
name: hud-handoff
description: Write a pointer-only handoff when the next session needs to continue a long task without this conversation. Use for a long or unknown pause, when changing sessions, or when the user ends a long session.
---

# Handoff to a fresh session

A handoff carries the conversational delta, not a ledger or a chat summary. For a short pause, stay in the current
session and use `hud watch`, the client's queue, or `hud_read` with `wait_ms` (see `hud-delegate`).

## Write and stamp

Write only these sections, in at most 80 lines before stamping:

```markdown
# Handoff: <slug>
## Active Goal & Mode
<Goal from this conversation; interactive or autonomous/unattended; reply language.>
## Uncommitted Decisions & Constraints
<Decisions agreed in chat that are not yet recorded, or none.>
## Immediate Next Action
<The exact first check, dispatch, or reply the successor should make.>
## Pointers
<3–8 exact paths or IDs to open as needed.>
```

**Pointer-only rule:** Never paraphrase `docs/spec.md`, Objectives, tickets, `STATE.md`, or committed diffs.
Cite the existing path, ID, or commit instead. Keep paths within the repo or `HUD_HOME` and do not copy secrets,
credentials, or transcript excerpts.

Write to `tmp/handoff/<date>-<slug>-<8 hex random>.md` in the repo (write a private temp file, fsync, then rename).
Run `hud handoff stamp <file>` to add current Git and HUD runtime facts. Do not write or edit that block by hand;
restamp if the facts need refreshing. Keep the file at the same path until the successor confirms it read it.

## Continue

- For a **main-session successor** in herdr, use Claude mod's `/handoff [slug]` or run `hud handoff switch <file>`
  from main after stamping. Switch only when asked, not merely because you're writing a handoff for a pause.
  Do not use `hud_create`: it starts a worker, not main.
- When you are the successor, read the requested file, then run `hud handoff ack <file>` before continuing.
  HUD closes the old tab only after the acknowledgement. Its running jobs and open questions move to your pane;
  use `hud_read` to inspect them and `hud_respond` to answer. Leave the old tab alone while the switch is pending.
- Use `hud_create` only when continuing a worker task **as a worker**; point its brief at the handoff file.
- Settled job directories are deleted about a day after closure on a later watcher scan, taking reports and QA
  files with them. Record needed conclusions in the tracker or repo docs before handing off, then point there.
