// session.ts — drive a tmux first-mate pane: inject text via firstmate's own
// bin/fm-send.sh, mirror the pane, and read its transcript. This is the voice INPUT
// path (plan §2): STT text -> one verified fm-send.sh call -> the agent composer.
//
// Two pane-ownership modes:
//   - ATTACH (CEOCHAT_TARGET set): the broker attaches to an ALREADY-RUNNING first
//     mate the captain launched in tmux (same workspace/context as their real first
//     mate). We never kill it on teardown — we only detach.
//   - SPAWN (no target env): the broker owns a DEDICATED, throwaway `ceo-chat`
//     session in a temp cwd (the original self-contained demo path).
//
// SAFETY (task rules): the throwaway spawn is named `ceo-chat`, lives in a temp cwd,
// and is always killed on teardown; we refuse to spawn if a `ceo-chat` session
// exists. Either way we address panes via the explicit `session:window` escape hatch
// (which fm-send leaves unmarked) and never touch the captain's real sessions or any
// fm-<id> windows.

import { execFileSync, execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const FM_SEND = process.env.FM_SEND_BIN || '/home/acbecquet/firstmate/bin/fm-send.sh';
const SESSION = 'ceo-chat';
const WINDOW = 'agent';
export const TARGET = `${SESSION}:${WINDOW}`;

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

type Log = (msg: string) => void;
const noop: Log = () => {};

function sh(cmd: string, args: string[], opts: Record<string, unknown> = {}): string {
  return execFileSync(cmd, args, { encoding: 'utf8', ...opts }) as string;
}

export function sessionExists(name: string = SESSION): boolean {
  try {
    sh('tmux', ['has-session', '-t', name], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

export function capturePane(target: string = TARGET): string {
  try {
    return sh('tmux', ['capture-pane', '-p', '-t', target]);
  } catch {
    return '';
  }
}

// Like capturePane but preserves colour/attribute escape sequences (`-e`) so the
// web UI's xterm.js renders the pane with the same ANSI styling the captain would
// see in tmux. Plain capturePane (above) stays text-only for the idle-latch read.
export function capturePaneAnsi(target: string = TARGET): string {
  try {
    return sh('tmux', ['capture-pane', '-e', '-p', '-t', target]);
  } catch {
    return '';
  }
}

export interface SessionCtx {
  cwd: string;
  session: string;
  target: string;
  /** true = we spawned it (teardown kills it); false = attached (leave it running). */
  owned: boolean;
}

export interface TargetSpec {
  session: string;
  window: string;
  /** The `session:window` (or bare `session`) string passed to tmux / fm-send. */
  target: string;
}

// Resolve the ATTACH target from env. Prefer a single `CEOCHAT_TARGET="session:window"`
// (or bare `session`); else compose `CEOCHAT_TARGET_SESSION` [+ `CEOCHAT_TARGET_WINDOW`].
// Returns null when nothing is set -> the broker falls back to SPAWN mode.
export function resolveTargetFromEnv(
  env: Record<string, string | undefined> = process.env,
): TargetSpec | null {
  const full = (env.CEOCHAT_TARGET || '').trim();
  if (full) {
    const i = full.indexOf(':');
    const session = i >= 0 ? full.slice(0, i) : full;
    const window = i >= 0 ? full.slice(i + 1) : '';
    return { session, window, target: window ? `${session}:${window}` : session };
  }
  const session = (env.CEOCHAT_TARGET_SESSION || '').trim();
  if (session) {
    const window = (env.CEOCHAT_TARGET_WINDOW || '').trim();
    return { session, window, target: window ? `${session}:${window}` : session };
  }
  return null;
}

// Resolve a CONCRETE window for a bare-session attach target (no window given). tmux
// would otherwise follow the session's ACTIVE window, so if the captain switches
// windows our inject/mirror/cwd would mis-target. We pin once at attach time: prefer
// the active window now, else the first window. Returns '' if the list can't be read.
export function resolveSessionWindow(session: string): string {
  let out: string;
  try {
    out = sh('tmux', ['list-windows', '-t', session, '-F', '#{window_index} #{window_active}']);
  } catch {
    return '';
  }
  const rows = out.split('\n').map((r) => r.trim()).filter(Boolean);
  if (!rows.length) return '';
  const active = rows.find((r) => /\s1$/.test(r));
  const chosen = active ?? rows[0]!;
  return chosen.split(/\s+/)[0] ?? '';
}

// The working directory a pane's foreground process runs in — used to locate the
// transcript project dir of an attached first mate (claude writes its JSONL under a
// dir mangled from this cwd). Empty string if the target can't be resolved.
export function paneCurrentPath(target: string): string {
  try {
    return sh('tmux', ['display-message', '-p', '-t', target, '-F', '#{pane_current_path}']).trim();
  } catch {
    return '';
  }
}

// Attach to an ALREADY-RUNNING first mate the captain launched in tmux. Validates the
// session/pane exists and derives its cwd (for the transcript tap). Does NOT spawn,
// does NOT accept any trust dialog, and is NEVER killed on teardown (owned: false).
export function attachTarget(spec: TargetSpec, { log = noop }: { log?: Log } = {}): SessionCtx {
  if (!sessionExists(spec.session)) {
    throw new Error(
      `target tmux session '${spec.session}' does not exist. Launch a first mate in tmux ` +
      `(npm run firstmate) and export CEOCHAT_TARGET=${spec.target}, or point CEOCHAT_TARGET ` +
      `at your already-running first mate's session:window.`,
    );
  }
  // Bare session (no window): pin a concrete window NOW so inject/mirror/cwd never
  // drift to whatever window the captain later makes active in that session.
  let target = spec.target;
  if (!spec.window) {
    const window = resolveSessionWindow(spec.session);
    if (window) {
      target = `${spec.session}:${window}`;
      log(`bare session '${spec.session}' -> pinned to window ${target}`);
    }
  }
  const cwd = paneCurrentPath(target);
  if (!cwd) {
    throw new Error(
      `could not resolve pane for target '${target}' — check the window name ` +
      `(tmux list-windows -t ${spec.session}).`,
    );
  }
  log(`attaching to existing first mate at ${target} (cwd ${cwd})`);
  return { cwd, session: spec.session, target, owned: false };
}

// Launch a real claude harness in the throwaway session, mirroring how firstmate
// spawns one: prompt suggestions off + skip the permission prompts so it reaches an
// interactive composer unattended. Returns { cwd } — the agent's working dir, whose
// mangled name locates its transcript.
export function spawnCeoChat({ log = noop }: { log?: Log } = {}): SessionCtx {
  if (sessionExists()) {
    throw new Error(
      `a tmux session named '${SESSION}' already exists — refusing to touch it. ` +
      `Kill it yourself if it is a leftover spike session.`,
    );
  }
  const cwd = mkdtempSync(join(tmpdir(), 'ceochat-session-'));
  const launch =
    'CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false claude --dangerously-skip-permissions';
  log(`tmux new-session ${SESSION} (cwd ${cwd})`);
  sh('tmux', ['new-session', '-d', '-s', SESSION, '-n', WINDOW, '-c', cwd, launch]);
  return { cwd, session: SESSION, target: TARGET, owned: true };
}

export function teardown({ cwd, log = noop }: { cwd?: string; log?: Log } = {}): void {
  try {
    if (sessionExists()) {
      sh('tmux', ['kill-session', '-t', SESSION]);
      log(`killed tmux session ${SESSION}`);
    }
  } catch (e) {
    log('teardown: kill-session failed: ' + (e as Error).message);
  }
  if (cwd) {
    try { rmSync(cwd, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

// Poll the pane until the claude composer is drawn and idle, handling the one-time
// "trust this folder" dialog that claude shows for a fresh cwd
// (`--dangerously-skip-permissions` does NOT bypass it). Accept it in-band.
export async function waitForComposer(
  { target = TARGET, timeoutMs = 90000, log = noop }: { target?: string; timeoutMs?: number; log?: Log } = {},
): Promise<boolean> {
  const start = performance.now();
  let trusted = false;
  while (performance.now() - start < timeoutMs) {
    const pane = capturePane(target);
    if (!trusted && /trust this folder|Yes, I trust/i.test(pane)) {
      log('accepting "trust this folder" dialog');
      try { sh('tmux', ['send-keys', '-t', target, 'Enter']); } catch { /* retry next loop */ }
      trusted = true;
      await sleep(1500);
      continue;
    }
    if (
      /[❯>]\s*$/m.test(pane) ||
      /bypass permissions/i.test(pane) ||
      /\bfor shortcuts\b/i.test(pane) ||
      /Welcome to Claude Code/i.test(pane)
    ) {
      // The composer can paint a beat before it accepts Enter (worst right after
      // the trust dialog), which otherwise swallows the first Enter. Settle.
      await sleep(trusted ? 3500 : 1500);
      log('composer ready');
      return true;
    }
    await sleep(500);
  }
  log('composer wait timed out (continuing anyway)');
  return false;
}

// A benign Claude Code modal that would otherwise SWALLOW the next injected message
// (the captain's "nothing after refresh" wedge): the periodic "How is Claude doing
// this session?" feedback/rating prompt, and the first-run "trust this folder" dialog.
// We only ever act on these KNOWN, benign dialogs — never auto-answer a real question.
export interface BenignModal {
  /** machine id for diagnostics (e.g. 'feedback-rating', 'trust-folder'). */
  kind: string;
  /** the tmux key to send to dismiss/accept it ('Escape' to dismiss, 'Enter' to accept). */
  key: string;
  /** human description for the diagnostics surface. */
  detail: string;
}

// Pure detector: given a captured pane, return the benign modal to dismiss, or null.
// Conservative — matches only the two specific dialogs above so an ordinary turn (or a
// genuine question to the captain) is never auto-answered.
export function detectBenignModal(pane: string): BenignModal | null {
  const p = pane || '';
  if (/how is claude doing this session/i.test(p) || /\brate (?:this|your) session\b/i.test(p)) {
    return {
      kind: 'feedback-rating', key: 'Escape',
      detail: '"How is Claude doing this session?" rating prompt (dismissed, no rating)',
    };
  }
  if (/do you trust the files in this folder|trust this folder|yes, i trust/i.test(p)) {
    return {
      kind: 'trust-folder', key: 'Enter',
      detail: '"trust this folder" first-run dialog (accepted)',
    };
  }
  return null;
}

// Detect + auto-dismiss a benign modal in the live pane BEFORE injecting, so the
// message lands in the composer, not the popup. Returns the dismissed modal (for the
// diagnostics surface) or null. Injectable (capture/sendKey/sleep) for the harness.
export interface DismissDeps {
  capture: () => string;
  sendKey: (key: string) => void;
  sleep?: (ms: number) => Promise<void>;
  log?: Log;
}
export async function dismissBenignModals(deps: DismissDeps): Promise<BenignModal | null> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = deps.log ?? noop;
  const modal = detectBenignModal(deps.capture());
  if (!modal) return null;
  log(`auto-dismissing benign modal: ${modal.detail} -> ${modal.key}`);
  deps.sendKey(modal.key);
  await sleep(400);
  // Best-effort: if the SAME benign modal is still up, dismiss once more, then give up
  // (never loop — we only ever touch the two known dialogs).
  if (detectBenignModal(deps.capture())) {
    deps.sendKey(modal.key);
    await sleep(400);
  }
  return modal;
}

// Send one tmux key (e.g. 'Escape', 'Enter') to a pane. Best-effort; used to dismiss
// the benign modals above before injecting.
export function sendKey(target: string, key: string): void {
  try { sh('tmux', ['send-keys', '-t', target, key]); } catch { /* best effort */ }
}

// Clear anything sitting in the composer (kill-line + Escape) — also our recovery
// after a swallowed Enter, which leaves our text in the composer.
export function clearComposer(target: string = TARGET): void {
  try {
    sh('tmux', ['send-keys', '-t', target, 'C-u']);
    sh('tmux', ['send-keys', '-t', target, 'Escape']);
  } catch { /* best effort */ }
}

// Is `line` still sitting in the live composer input box?
export function composerHoldsText(line: string, target: string = TARGET): boolean {
  return paneHoldsText(capturePane(target), line);
}

// Pure helper (testable): does this captured pane's composer row hold `line`?
export function paneHoldsText(pane: string, line: string): boolean {
  const head = line.replace(/\s+/g, ' ').trim().slice(0, 24);
  if (!head) return false;
  let promptRow = '';
  for (const r of pane.split('\n')) {
    const m = r.match(/^\s*[❯>]\s?(.*)$/);
    if (m) promptRow = m[1]!;
  }
  return promptRow.replace(/\s+/g, ' ').includes(head.slice(0, 16));
}

// ---- dim-ghost / border-aware composer reader (mirrors firstmate's
// bin/fm-tmux-lib.sh fm_tmux_strip_ghost + fm_tmux_composer_state) ----
//
// claude renders a predicted-next-prompt SUGGESTION as dim/faint (ANSI SGR 2) text
// inside an otherwise-empty composer. A plain `capture-pane` can't tell that ghost
// apart from text a human actually typed, so the injection idempotence check below
// (clear OUR stuck text, but NEVER clobber a human mid-typing) must read the composer
// with styling and drop the dim runs first. These pure helpers do exactly that, so
// the harness can assert them, and ceo-chat classifies the pane the same way the
// away-mode daemon does.

// Strip dim/faint (SGR 2) styled runs and all ESC sequences from ONE styled capture
// line, leaving the normal-intensity bytes a human actually typed. A reset (SGR 0) or
// normal-intensity (SGR 22) ends a dim run; an RGB/256 colour payload (38/48/58) is
// skipped so a "2" inside it (truecolour mode) never reads as dim. Pure. Mirrors the
// awk in fm_tmux_strip_ghost.
export function stripDimGhost(styled: string): string {
  let out = '';
  let dim = false;
  const n = styled.length;
  let i = 0;
  while (i < n) {
    const c = styled[i]!;
    if (c === '\x1b') {
      if (styled[i + 1] === '[') {
        let j = i + 2;
        let params = '';
        while (j < n && !/[@-~]/.test(styled[j]!)) { params += styled[j]!; j++; }
        if (j < n && styled[j] === 'm') {
          const codes = (params === '' ? '0' : params).split(';');
          for (let p = 0; p < codes.length; p++) {
            const code = (codes[p]!.split(':')[0] || '0');
            if (code === '38' || code === '48' || code === '58') {
              // Skip the colour payload so its digits don't flip the dim flag.
              const mode = codes[p + 1];
              if (mode !== undefined && mode.indexOf(':') === -1) {
                const mc = mode.split(':')[0] || '0';
                if (mc === '5') p += 2; else if (mc === '2') p += 4; else p += 1;
              }
            } else if (code === '2') dim = true;
            else if (code === '0' || code === '22') dim = false;
          }
        }
        if (j < n) { i = j + 1; continue; }
      }
      i += 1; continue; // lone/other ESC: drop the ESC byte only
    }
    if (!dim) out += c;
    i++;
  }
  return out;
}

// The plain composer content from a multi-row styled capture ending at the caret row.
// Each row is ghost-stripped and box-border-stripped (│ ┃ everywhere, an ASCII '|'
// only at the row edges - an interior '|' is prompt text, never a border). The
// composer's head row is the LAST row that STARTS with the claude prompt glyph
// (only ❯ or >, anchored at row start - '#'/'$'/'%' are prompt TEXT, not glyphs, so
// "check PR #15" is never truncated at the '#'); its post-glyph text joined with the
// continuation rows below it (a wrapped prompt) is the content. Rows above the glyph
// row are conversation, not composer. '' for a blank/bare composer - the signal
// that the box is safe to type into. No glyph row (a dialog/odd pane) -> the whole
// stripped capture, '' when that capture is just claude's busy footer. Pure.
export function composerContent(styled: string): string {
  const rows = styled.split('\n').map((row) => {
    const s = stripDimGhost(row).replace(/[│┃]/g, ' ');
    return s.replace(/^(\s*)\|/, '$1 ').replace(/\|(\s*)$/, ' $1');
  });
  let head = '';
  let glyphRow = -1;
  for (let i = 0; i < rows.length; i++) {
    const m = rows[i]!.match(/^\s*[❯>]\s?(.*)$/);
    if (m) { glyphRow = i; head = m[1]!; }
  }
  if (glyphRow >= 0) {
    // Post-glyph text is genuine composer input - a prompt that itself mentions
    // "working..." or "esc to interrupt" is never mistaken for the busy footer.
    return [head, ...rows.slice(glyphRow + 1)].join(' ').replace(/\s+/g, ' ').trim();
  }
  const s = rows.join(' ').replace(/\s+/g, ' ').trim();
  // A glyph-less capture may BE claude's busy footer - that is not pending input.
  if (/esc (?:to )?interrupt|Working\.\.\./i.test(s)) return '';
  return s;
}

// Does the composer's plain content correspond to `line` we injected? A line of >= 16
// normalized chars matches on its first-16-char head (a discriminating prefix - the
// reader joins a wrapped prompt's head row with its continuation rows, so the head is
// always present in the content). A SHORTER line (the raw yes/no/ok confirmations the
// D4 guard-send path injects) must EQUAL the content exactly: a substring test would
// claim human text that merely contains the word ("not sure yet" contains "no"), and
// the reconcile path would clear it - prefer a false-FOREIGN (harmless defer) over a
// false-OURS (clobbered human text).
export function composerMatchesLine(content: string, line: string): boolean {
  const norm = line.replace(/\s+/g, ' ').trim();
  if (!norm) return false;
  const c = content.replace(/\s+/g, ' ').trim();
  if (norm.length < 16) return c === norm;
  return c.includes(norm.slice(0, 16));
}

// Read the live composer's plain content (dim-ghost/border-aware). Captures the styled
// rows from the top of the visible pane THROUGH the caret row - a wrapped prompt puts
// the caret on its LAST row, so a caret-row-only capture would see only the tail, never
// the head row that bears the composer glyph. composerContent anchors on the LAST glyph
// row, so the conversation rows above the box never read as composer content. '' on an
// empty box or an unreadable pane (fail-safe: an unknown pane is treated as empty so
// injection is never blocked by a transient tmux read error).
export function readComposerContent(target: string = TARGET): string {
  let cy: string;
  try {
    cy = sh('tmux', ['display-message', '-p', '-t', target, '-F', '#{cursor_y}']).trim();
  } catch { return ''; }
  if (!/^\d+$/.test(cy)) return '';
  let raw: string;
  try {
    raw = sh('tmux', ['capture-pane', '-e', '-p', '-t', target, '-S', '0', '-E', cy]);
  } catch { return ''; }
  return composerContent(raw);
}

function fmSendOnce(line: string, { target = TARGET, log = noop }: { target?: string; log?: Log }): Promise<number> {
  return new Promise<number>((resolve) => {
    log(`fm-send.sh ${target} "${line.length > 60 ? line.slice(0, 57) + '…' : line}"`);
    // More headroom than fm-send's default 3 Enter-retries: a freshly-booted
    // harness can briefly swallow the first Enter.
    const env = { ...process.env, FM_SEND_RETRIES: '6', FM_SEND_SLEEP: '0.5' };
    execFile(FM_SEND, [target, line], { encoding: 'utf8', timeout: 45000, env }, (err) => {
      const code = (err as { code?: unknown } | null)?.code;
      resolve(err ? (typeof code === 'number' ? code : 1) : 0);
    });
  });
}

export interface VerifiedSubmitResult {
  ok: boolean;
  fmExit: number;
  composerVerified: boolean;
  retried: boolean;
}

export interface VerifiedSubmitDeps {
  /** Type the line into the composer ONCE and submit it (fm-send: type + its own
   *  internal Enter-only retry). Returns the fm-send exit code. */
  typeAndSubmit: (line: string) => Promise<number>;
  /** Press Enter ONLY - submit already-typed text WITHOUT retyping it. The
   *  swallowed-Enter recovery: the text is already in the box, so retyping would
   *  duplicate the message (the steer-injection duplication). */
  submitEnter: () => Promise<void>;
  /** The live composer's plain content (dim-ghost/border-aware), '' when the box is
   *  empty. Source of truth for both submit verification and idempotence. */
  readComposer: () => string;
  /** Clear the composer (kill-line + Escape). */
  clear: () => void;
  sleep: (ms: number) => Promise<void>;
  log?: Log;
}

export interface VerifiedSubmitOpts {
  pollTries?: number;
  pollMs?: number;
  /** Text a PRIOR (superseded) injection left UNSUBMITTED in the composer, if any.
   *  Injection idempotence: our own stuck text is cleared before we type the new
   *  prompt; text that matches NEITHER this nor `line` is treated as human input and
   *  is DEFERRED, never clobbered. */
  pending?: string;
  /** How long to wait for FOREIGN (human) composer text to clear before giving up. */
  deferTries?: number;
  deferMs?: number;
  /** How many times to clear+verify OUR own stuck text before proceeding loudly. */
  clearTries?: number;
}

// Before typing a (possibly superseding) prompt, reconcile whatever is already sitting
// in the composer. Injection idempotence (the steer-duplication fix): a superseded
// steer re-run must never type ON TOP of the previous, still-unsubmitted combined
// prompt - that concatenates copies which submit as one giant message. So:
//   - empty box                              -> return, safe to type.
//   - holds OUR own stuck text (== `pending` -> our last injection, or a partial of the
//     `line` we're about to type)            -> clear it, verify, then type.
//   - holds text we did NOT write (a human   -> DEFER (bounded): never clobber human
//     mid-typing in the pane)                    input; give up loudly if it never clears.
// Uses the dim-ghost-aware reader so a claude ghost suggestion reads as empty (not human
// input). Pure/injectable.
async function reconcileComposer(
  line: string,
  deps: VerifiedSubmitDeps,
  opts: VerifiedSubmitOpts,
): Promise<void> {
  const log = deps.log ?? noop;
  const pending = opts.pending;
  const deferTries = opts.deferTries ?? 10;
  const deferMs = opts.deferMs ?? 500;
  const clearTries = opts.clearTries ?? 4;
  for (let i = 0; ; i++) {
    const content = deps.readComposer().trim();
    if (!content) return; // empty box -> safe to type
    const ours =
      (pending !== undefined && pending !== '' && composerMatchesLine(content, pending)) ||
      composerMatchesLine(content, line);
    if (ours) {
      log('composer holds our own unsubmitted injection -> clearing before typing (idempotent)');
      // Clear and VERIFY it emptied before typing - typing on top would re-create the
      // concatenation. Escalate a bounded number of times (a single kill-line can miss a
      // long wrapped prompt or race a redraw).
      for (let c = 0; c < clearTries; c++) {
        deps.clear();
        await deps.sleep(400);
        if (!deps.readComposer().trim()) return; // verified empty
      }
      // Still holding our own text after repeated clears. Proceeding preserves the
      // correction (D5: never silently lose it) at the cost of a possible duplicate, so
      // make the failure LOUD - an unclearable composer is a real tmux/keybinding problem.
      log('WARNING: composer would not clear after ' + clearTries +
        ' attempts - proceeding to type (correction preserved; possible duplicate)');
      return;
    }
    if (i >= deferTries) {
      throw new Error('composer holds text we did not write (human input) - refusing to overwrite');
    }
    log('composer holds foreign text (human?) -> deferring, not clobbering');
    await deps.sleep(deferMs);
  }
}

// PHASE-0 FINDING baked in (regression-guarded): on claude v2.1.x, fm-send.sh
// frequently EXITS NON-ZERO ("Enter swallowed") even though the text DID submit and
// the agent replies — a false negative from its composer-clear read. So
// composer-cleared (verified by US, independent of fm-send) is the source of truth.
//
// TWO invariants keep a superseding steer re-run from DUPLICATING the message
// (captain's live 2026-07-26 four-copy bug):
//   1. IDEMPOTENCE - reconcileComposer() clears our own stuck text (never a human's)
//      BEFORE typing, so round N+1 never piles onto round N's unsubmitted prompt.
//   2. ENTER-ONLY RETRY - a swallowed Enter leaves our text in the box, so the retry
//      presses Enter again; it NEVER retypes the line (retyping was the two-copies-
//      per-round half of the bug). Mirrors fm-send's own verified-submit contract.
//
// Pure/injectable so the validation harness can drive every branch deterministically.
export async function verifiedSubmit(
  line: string,
  deps: VerifiedSubmitDeps,
  opts: VerifiedSubmitOpts = {},
): Promise<VerifiedSubmitResult> {
  const log = deps.log ?? noop;
  const pollTries = opts.pollTries ?? 16;
  const pollMs = opts.pollMs ?? 500;
  const cleared = (): boolean => !composerMatchesLine(deps.readComposer(), line);

  // (1) Idempotence: clear our own leftover / never clobber human text, before typing.
  await reconcileComposer(line, deps, opts);

  const exit1 = await deps.typeAndSubmit(line);
  for (let i = 0; i < pollTries; i++) {
    if (cleared()) {
      if (exit1 !== 0) {
        log('note: fm-send exited non-zero but composer CLEARED -> submit landed (false-negative)');
      }
      return { ok: true, fmExit: exit1, composerVerified: true, retried: false };
    }
    await deps.sleep(pollMs);
  }

  // (2) Composer still holds our text -> the Enter was swallowed. Retry ENTER ONLY -
  // the line is already typed, so pressing Enter again submits it without duplicating.
  log('composer still holds the text -> retrying Enter only (never retype)');
  await deps.submitEnter();
  for (let i = 0; i < pollTries; i++) {
    if (cleared()) {
      return { ok: true, fmExit: exit1, composerVerified: true, retried: true };
    }
    await deps.sleep(pollMs);
  }
  throw new Error('text not submitted (composer still holds it after Enter-only retry)');
}

// Real verified submit against the live tmux session. `pending` is the text a prior,
// superseded injection may have left in this pane's composer (tracked by the Broker per
// session) so idempotence can recognize + clear OUR own stuck text without touching a
// human's.
export async function fmSend(
  line: string,
  { target = TARGET, log = noop, pending }: { target?: string; log?: Log; pending?: string } = {},
): Promise<VerifiedSubmitResult> {
  return verifiedSubmit(line, {
    typeAndSubmit: (l) => fmSendOnce(l, { target, log }),
    submitEnter: async () => { sendKey(target, 'Enter'); },
    readComposer: () => readComposerContent(target),
    clear: () => clearComposer(target),
    sleep,
    log,
  }, { pending });
}
