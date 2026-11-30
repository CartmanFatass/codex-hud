#!/usr/bin/env bash
# Sourced by ./install; REPO, HUD_HOME and BIN_DIR are exported by core.
hud_claude_command_line='Run one panel command with Bash (`hud panel open` for bare/on, `hud panel` for toggle, `hud panel hide` for off, `hud panel close` to stop, `hud panel status` to check) and report the state it prints, or report the error without retrying.'
hud_claude_bare_toggle_command_line='Run `hud panel` once with Bash (`hud panel` for bare/toggle, `open` for on, `hide` for off, `close` to stop, `status` to check) and report the state it prints, or report the error without retrying.'
hud_claude_prev_command_line='Run `hud panel` once with Bash to toggle the HUD dock. Report whether it opened or closed, or report the error without retrying.'
hud_claude_legacy_command_line='Run `hud panel` with Bash and report the pane id it prints.'

hud_claude_owns_command() {
  case "$1" in
    "$hud_claude_command_line"|"$hud_claude_bare_toggle_command_line"|"$hud_claude_prev_command_line"|"$hud_claude_legacy_command_line") return 0 ;;
    *) return 1 ;;
  esac
}

hud_claude_settings() {
  node - "$1" "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json" "$BIN_DIR/hud-statusline" "$HUD_HOME/claude.json" <<'NODE'
const fs = require('node:fs');
const [action, file, command, claudeJson] = process.argv.slice(2);
const backup = file + '.hud-backup';
const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
const hudStatusLine = (line) =>
  line && typeof line === 'object' && line.type === 'command' &&
  typeof line.command === 'string' && line.command.endsWith('hud-statusline');
const writeSettings = () => {
  // Write through a symlink (e.g. into a dotfiles repo); keep the target's mode.
  const target = fs.existsSync(file) ? fs.realpathSync(file) : file;
  const mode = fs.existsSync(target) ? fs.statSync(target).mode & 0o777 : 0o600;
  const tmp = target + '.hud-tmp';
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.chmodSync(tmp, mode); // The installer's creation umask need not match the owner's.
  fs.renameSync(tmp, target);
};
if (action === 'install') {
  if (!fs.existsSync(backup)) {
    if (fs.existsSync(file)) fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
    else fs.writeFileSync(backup, '{}\n', { flag: 'wx', mode: 0o600 });
  }
  // Keep an owner's non-HUD statusline; install or refresh our global entry otherwise.
  if (!settings.statusLine || hudStatusLine(settings.statusLine)) {
    settings.statusLine = { type: 'command', command, refreshInterval: 5 };
    writeSettings();
  }
} else {
  if (hudStatusLine(settings.statusLine)) {
    delete settings.statusLine;
    const original = fs.existsSync(backup) ? JSON.parse(fs.readFileSync(backup, 'utf8')) : {};
    if (original.statusLine && !hudStatusLine(original.statusLine)) settings.statusLine = original.statusLine;
    writeSettings();
  }
  if (fs.existsSync(backup)) {
    const original = JSON.parse(fs.readFileSync(backup, 'utf8'));
    // The backup may hold the only copy of a pre-HUD owner statusLine: keep it then.
    const lost =
      original.statusLine && !hudStatusLine(original.statusLine) &&
      JSON.stringify(original.statusLine) !== JSON.stringify(settings.statusLine);
    if (!lost) fs.unlinkSync(backup);
  }
  if (fs.existsSync(claudeJson)) {
    const legacy = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
    if (Object.keys(legacy).length === 1 && hudStatusLine(legacy.statusLine)) fs.unlinkSync(claudeJson);
  }
}
NODE
}

hud_ext_install() {
  local config="${CLAUDE_CONFIG_DIR:-$HOME/.claude}" skill name link source_settings command_file
  if command -v claude >/dev/null; then
    claude mcp remove -s user hud 2>/dev/null || true
    claude mcp add -s user hud -e HUD_MCP_SURFACE=roles -- "$BIN_DIR/hud-mcp"
  else
    printf 'Warning: claude is not on PATH; skipping MCP registration.\n' >&2
  fi

  mkdir -p -- "$config/skills" "$BIN_DIR"
  for name in hud-delegate hud-setup hud-handoff; do
    skill="$config/skills/$name"
    if [[ -L "$skill" || ! -e "$skill" ]]; then
      ln -sfn -- "$REPO/integrations/skills/$name" "$skill"
    else
      printf 'Warning: keeping existing non-symlink skill: %s\n' "$skill" >&2
    fi
  done
  # Drop links earlier installs made for retired and optional skills.
  for name in to-tickets grill-with-docs to-spec hud-build; do
    skill="$config/skills/$name"
    if [[ -L "$skill" && "$(readlink -m "$skill")" == "$REPO/"* ]]; then
      rm -- "$skill"
    elif [[ "$name" == to-tickets && ( -L "$skill" || -e "$skill" ) ]]; then
      printf 'Warning: keeping existing skill not owned by HUD: %s\n' "$skill" >&2
    fi
  done
  link="$BIN_DIR/hud-statusline"
  if [[ ! -L "$link" && -e "$link" ]]; then
    printf 'Error: command already exists: %s\n' "$link" >&2
    return 1
  fi
  ln -sfn -- "$REPO/bin/hud-statusline" "$link"
  if [[ -f "$config/plugins/claude-hud/config.json" ]]; then
    # On a re-run, import the original wrapper rather than our replacement command.
    source_settings="$config/settings.json"
    [[ ! -f "$source_settings.hud-backup" ]] || source_settings+=".hud-backup"
    "$BIN_DIR/hud" statusline import --from "$config/plugins/claude-hud/config.json" --settings "$(readlink -f -- "$source_settings")" --apply
  fi
  command_file="$config/commands/hud.md"
  mkdir -p -- "$config/commands"
  local current_command=''
  [[ ! -f "$command_file" ]] || current_command="$(cat -- "$command_file")"
  if [[ -f "$command_file" ]] && ! hud_claude_owns_command "$current_command"; then
    printf 'Warning: keeping existing command file: %s\n' "$command_file" >&2
  else
    printf '%s\n' "$hud_claude_command_line" > "$command_file"
  fi
  hud_claude_settings install
}

hud_ext_uninstall() {
  local link command_file agy_hook="$HUD_HOME/integrations/agy/pre-invocation.sh"
  if command -v claude >/dev/null; then
    claude mcp remove -s user hud 2>/dev/null || true
  fi
  hud_claude_settings uninstall
  command_file="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/commands/hud.md"
  if [[ -f "$command_file" ]]; then
    local current_command
    current_command="$(cat -- "$command_file")"
    if hud_claude_owns_command "$current_command"; then
      rm -- "$command_file"
    fi
  fi
  for link in \
    "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/hud-delegate" \
    "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/hud-setup" \
    "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/grill-with-docs" \
    "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/to-spec" \
    "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/to-tickets" \
    "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/hud-handoff" \
    "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/hud-build"; do
    if [[ -L "$link" && "$(readlink -m "$link")" == "$REPO/"* ]]; then
      rm -- "$link"
    elif [[ "${link##*/}" == to-tickets && ( -L "$link" || -e "$link" ) ]]; then
      printf 'Warning: keeping existing skill not owned by HUD: %s\n' "$link" >&2
    fi
  done
  # Antigravity uses the same launcher while its HUD hook is installed.
  link="$BIN_DIR/hud-statusline"
  if [[ -L "$link" && "$(readlink -m "$link")" == "$REPO/"* &&
        ! ( -L "$agy_hook" && "$(readlink "$agy_hook")" == "$REPO/integrations/agy/pre-invocation.sh" ) ]]; then
    rm -- "$link"
  fi
}
