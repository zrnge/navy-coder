// Path identity, shared by every module that compares two paths.
//
// Windows paths are case-insensitive — every path/root-identity comparison
// needs to fold case there (and nowhere else). `fold` is the bare case-fold;
// `foldPath` additionally normalizes first (mixed slash styles, redundant
// `.`/`..` segments, trailing separators), for callers comparing two real
// filesystem paths rather than an already-known-clean string. One shared pair
// instead of nine-plus independent inline copies, so a correction to either
// rule can't be applied to some call sites and missed on others.
//
// Lives here rather than in extension.js because src/projects.js needs the same
// pair, and importing it back out of extension.js would be circular.

const path = require('path');

function fold(p) { return process.platform === 'win32' ? p.toLowerCase() : p; }
function foldPath(p) { return fold(path.normalize(p)); }

// Files that something other than Navy will EXECUTE, or obey as configuration
// for what to execute, with nobody running a command: git hooks and
// .git/config (core.fsmonitor runs on every `git status`, which VS Code's own
// git extension issues on its own), .vscode/ (tasks that run on folder open,
// settings that name executables), husky's hooks folder and direnv's .envrc.
// A write to one of these is a way to run code, so it always asks, even with
// navy.approvalMode on auto-approve, which is meant to cover only bounded,
// undoable edits.
//
// Folded to lower case on EVERY platform, not just Windows: macOS volumes are
// case-insensitive by default, so .GIT/hooks is .git/hooks there too. On
// Windows, NTFS drops trailing dots and spaces (".git." is ".git") and a
// folder also answers to its 8.3 short name (GIT~1).
const RUNS_ON_ITS_OWN_DIRS = new Set(['.git', '.vscode', '.husky']);
const RUNS_ON_ITS_OWN_FILES = new Set(['.envrc']);
function runsOnItsOwn(p) {
  const parts = path.normalize(String(p || '')).split(/[\\/]+/).map(s => s.toLowerCase().replace(/[. ]+$/, (m) => (s === m ? m : '')));
  for (const seg of parts) {
    if (RUNS_ON_ITS_OWN_DIRS.has(seg)) return true;
    if (/^(git|vscode|husky)~\d+$/.test(seg)) return true;
  }
  return RUNS_ON_ITS_OWN_FILES.has(parts[parts.length - 1] || '');
}

// What the approval says about such a file, so the person knows this is not
// an ordinary edit before approving it. Null for an ordinary file.
function runsOnItsOwnWarning(...paths) {
  const hit = paths.find(p => p && runsOnItsOwn(p));
  if (!hit) return null;
  return `This file can make code run without you running anything: ${path.basename(hit)} is in a place git, VS Code or your shell acts on by itself (git hooks and config, .vscode tasks and settings, .husky, .envrc). Approve only if you asked for exactly this change.`;
}

module.exports = { fold, foldPath, runsOnItsOwn, runsOnItsOwnWarning };
