# Installer extensions

`./install --with claude,claude-mod,pi,codex,agy,browser,herdr` sources each selected `install.d/<name>.sh` and calls
`hud_ext_install`. Extensions define both `hud_ext_install` and `hud_ext_uninstall`.
An optional `hud_ext_check` runs after name validation, before builds or filesystem changes
(install only); herdr and browser use it to refuse missing requirements without changing anything.
The functions receive exported environment variables `REPO` (checkout root), `HUD_HOME`
(default `$HOME/.hud`) and `BIN_DIR` (`$HOME/.local/bin`). Hooks should be idempotent;
a failing hook stops the installer.

`./install` refreshes the extensions remembered in `$HUD_HOME` using the current
client home settings. Use `--with name,...` once to register extensions installed by
older installers. The `browser` check is not remembered. Unless
`--skip-build` is set, the installer runs `npm ci` if the checkout has no recorded
hash for its current `package-lock.json`.

`./install --uninstall` calls `hud_ext_uninstall` for every `install.d/*.sh` present
and removes the core command links. `--with name,...` removes and forgets only
those extensions, leaving core commands intact. Both forms keep HUD data.

Run `CODEX_HOME=... ./install --with codex` to install or refresh each additional
Codex home (default `~/.codex`). The installer remembers the extension name, not
individual Codex homes. Before the full uninstall, remove each extra home's
registration with `CODEX_HOME=<home> hud uninstall --with codex`, then run the full
uninstall for the remaining home.

## Status lines are always on; only the panel is opt-in

After installing the selected extensions, ordinary `claude` and `pi` launches load
Claude's statusline and pi's footer. The `agy` extension configures Antigravity's statusline.
Codex's bottom bar comes with `codexH` on the `herdr-hud` fork's pane strip (no tmux).
The installer never edits shell rc files; with the Codex extension selected it prints
only this function to paste into your shell rc:

```sh
codexH() { hud codex "$@"; }
```

`codexH` launches Codex directly inside the current herdr pane with a bottom pane strip
and leaves `CODEX_HOME` to the caller.

The panel never opens by itself: `/hud` in Claude, Codex and pi shows the same dock on a herdr fork with the `dock` capability, leaving it shown if already visible. `/hud toggle` shows or collapses it.
Claude gets a `/hud` command file and Codex gets a `/hud` skill (`hud`); both run `hud panel open` for bare `/hud` and report the result.
Pi gets `/hud` from the display package. In a shell, use `hud panel` to toggle or `hud panel --here` to run in the current terminal.

## What each extension changes

Claude, Codex and pi get the ticket method through `hud_tickets`. Installing a new version removes the retired
`to-tickets` symlink if it points into this checkout; any other file or link at that path is kept with a warning.

- **claude**: registers the HUD MCP (`claude mcp add -s user hud`), links the
  `hud-delegate`, `hud-setup` and `hud-handoff` skills and `hud-statusline`, writes `~/.claude/commands/hud.md`, and
  writes the HUD `statusLine` into global `settings.json` (refresh interval 5),
  following symlinks and retaining a one-time plain `.hud-backup`. An owner's own
  non-HUD statusline is left alone. Uninstall removes the HUD statusline, restores
  a backed-up owner statusline, and removes the owned command and any old owned
  `$HUD_HOME/claude.json`. Unrelated settings and files stay.
- **claude-mod**: uses `claude` on PATH to add this checkout as the `myhud-local` marketplace
  and install `hud-mod` for the user. `/reload-plugins` reads the plugin from the checkout.
  One-time plain backups go in `.hud-claude-mod-backup` under the Claude config directory.
  Uninstall uses Claude's plugin and marketplace removal commands and keeps plugin data.
- **pi**: prepares and registers both `$HUD_HOME/pi-package` (delegation tools +
  `hud-delegate`, `hud-setup` and `hud-handoff` skills, the same set Claude and Codex get) and `$HUD_HOME/pi-display` (footer, Work segment, `/hud`)
  with `pi install`. Registration is idempotent, including hand-registered packages.
  It adds the `-extensions/p10k-footer.ts` filter to pi's settings and imports
  `p10k-footer.json` when present. Workers use the separate core-installed `$HUD_HOME/pi-worker/` entries and load neither interactive package. Uninstall uses `pi remove` for both packages,
  removes the generated directories (keeping `pi-package` if it contains an owner's `to-tickets` skill), and
  reverses the filter change.
- **codex**: registers the HUD MCP (`codex mcp add hud`), links the
  `hud`, `hud-delegate`, `hud-setup` and `hud-handoff` skills and removes the legacy `$CODEX_HOME/prompts/hud.md` only if it
  still contains the HUD-owned line (uninstall also removes an old owned copy).
  Before MCP edits, the resolved `config.toml` gets a one-time plain `.hud-backup`.
  The official Codex commands may drop comments; a warning names that retained
  backup if the number of comment lines falls. No comments are reinserted.
  `hud codex` is the HUD launch (herdr pane-strip bar, no tmux); `/hud` shows the shared herdr dock.
- **agy**: requires `agy` on PATH. Stages the official `agy mcp remove/add` commands in an
  isolated home and copies only `mcpServers.hud` into `~/.gemini/config/mcp_config.json`,
  without rewriting foreign entries. Adds `mcp(hud/*)` to `permissions.allow` in
  `~/.gemini/antigravity-cli/settings.json` and configures the HUD `statusLine` unless
  an owner's non-HUD command is already set. Adds a named `hud` `PreInvocation` hook to
  `~/.gemini/config/hooks.json`, beside (not inside) herdr's hook. The hook runs
  `$HUD_HOME/integrations/agy/pre-invocation.sh`, currently a no-op. Edited files retain
  their modes and have one-time `.hud-agy-backup` copies. The installer writes HUD's
  main-session MCP instructions to `~/.gemini/antigravity-cli/mcp/hud/instructions.md`
  unless an owner file is already there. Uninstall reverses the HUD entries and
  removes unmodified HUD instructions without requiring `agy`; owner edits stay.
- **herdr**: checks PATH for `herdr` and `pi`,
  printing their locations and sources. Only missing `herdr` fails installation.
  Links the HUD herdr plugin (`hud.select-send`, at `integrations/herdr/plugin`) via
  `herdr plugin link`, and prints an optional `[[keys.command]]` snippet binding `prefix+a` in
  `~/.config/herdr/config.toml` without editing owner config. Uninstall unlinks
  `hud.select-send` via `herdr plugin uninstall` (no-op if already absent or if
  `herdr` is not on PATH).
- **browser**: checks PATH for `google-chrome`, `jev-ask`, `jev-aistudio` and `jev-flow`,
  printing locations and sources. Missing Chrome or `jev-ask` fails in preflight;
  the other CLIs are optional and reported. Nothing is installed, configured or launched:
  no HUD config, marker, browser directory or backup is written. Configure Chrome and
  the external Jev CLIs separately; their own setup is used for browser jobs. Uninstall
  is a stated no-op. Project reports browser availability with the same Chrome + `jev-ask`
  PATH check. The Decision API and panel need no browser extension.
