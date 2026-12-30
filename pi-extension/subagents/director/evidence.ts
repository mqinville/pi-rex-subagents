/**
 * Read-only Git evidence about one worker's checkout, for review before
 * verification. Nothing here writes: no index refresh, no objects, no refs.
 *
 * `text` is one page of a single report. Repository content in it is untrusted
 * worker output: control characters are escaped, files that usually hold
 * credentials are withheld, and token-shaped strings are redacted. That is a
 * best effort, not a guarantee. Untracked files are listed, never read.
 */
import { git, requireClean, validateWorkspace, type Workspace } from "./worktree.ts";

/** Characters of report per page. The footer comes on top. */
export const PAGE = 10_000;

interface Change {
  status: string;
  /** Repository-relative. Two entries for a rename: old, then new. */
  paths: string[];
}

const SENSITIVE =
  /(^|\/)(\.env(?!\.(example|sample|template)$)(\.[^/]*)?|\.envrc|\.netrc|\.npmrc|\.pypirc|\.git-credentials|id_(rsa|dsa|ecdsa|ed25519)|(credentials|secrets?)(\.(json|ya?ml|toml|ini|env|txt))?|[^/]*\.(pem|key|p12|pfx|keystore|jks|env))$/i;
const TOKENS =
  /\b(AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|sk-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[\w-]{30,}|npm_[A-Za-z0-9]{30,}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,})/g;
const NAME = "(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|authorization)";
// A quoted literal, or a long bare value that is not an expression.
const ASSIGNED = new RegExp(
  `(${NAME}[\\w-]*["']?\\s*(?::|=>?)\\s*)("[^"\\n]{6,}"|'[^'\\n]{6,}'|(?:Bearer |Basic )?[A-Za-z0-9_+/=-]{16,}(?![\\w.([]))`,
  "gi",
);

// Environment-file style, whatever the length of the value.
const ENV = /\b([A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]*=)(?![\s"'$])\S+/g;

function redact(text: string): string {
  let inKey = false;
  return text
    .split("\n")
    .map((line) => {
      if (/-----BEGIN [A-Z ]*PRIVATE KEY/.test(line)) inKey = true;
      // A new hunk or file ends a key whose end marker is not shown.
      else if (/^(@@|diff --git )/.test(line)) inKey = false;
      if (inKey) {
        if (/-----END [A-Z ]*PRIVATE KEY/.test(line)) inKey = false;
        return `${/^[+-]/.test(line) ? line[0] : " "}[redacted private key]`;
      }
      return line
        .replace(TOKENS, "[redacted]")
        .replace(ENV, "$1[redacted]")
        .replace(ASSIGNED, "$1[redacted]")
        .replace(/(:\/\/)[^/\s:@]*:[^/\s@]+@/g, "$1[redacted]@");
    })
    .join("\n");
}

/** Escapes terminal control and text-reordering characters. Keeps newlines and tabs. */
const sanitize = (text: string) =>
  text.replace(
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

/** A file name on one line, unambiguous whatever it contains. */
const quote = (path: string) => sanitize(redact(JSON.stringify(path)));

const DIFF = [
  "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--submodule=short",
  "--src-prefix=a/", "--dst-prefix=b/", "--find-renames",
];

/** `range` is what goes to `git diff`: two commits or `--cached`. */
function changes(cwd: string, range: string[]): Change[] {
  const fields = git(cwd, ...DIFF, "--name-status", "-z", ...range, "--").split("\0");
  const result: Change[] = [];
  for (let i = 0; i < fields.length && fields[i]; ) {
    const status = fields[i++];
    const count = /^[RC]/.test(status) ? 2 : 1;
    result.push({ status, paths: fields.slice(i, (i += count)) });
  }
  return result;
}

/**
 * Edits not yet staged. `git diff` would rewrite the index while looking for
 * them; `status` only reads it here, and `diff-files` shows their content.
 */
const unstagedChanges = (cwd: string): Change[] =>
  list(cwd, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=no")
    .filter((entry) => entry[1] !== " ")
    .map((entry) => ({ status: entry[1], paths: [entry.slice(3)] }));

const list = (cwd: string, ...args: string[]) => git(cwd, ...args).split("\0").filter(Boolean);
const lines = (title: string, items: string[]) =>
  `## ${title} (${items.length})\n${items.join("\n") || "none"}`;
const statusLines = (found: Change[]) => found.map((c) => `${c.status}\t${c.paths.map(quote).join(" -> ")}`);

/** Stats and patch for one range, without the content of sensitive files. */
function detail(cwd: string, title: string, range: string[] | "unstaged", found: Change[]): string {
  if (!found.length) return lines(title, []);
  // Both sides of a rename are withheld, or the new name would show the content.
  const withheld = found.filter((c) => c.paths.some((p) => SENSITIVE.test(p))).flatMap((c) => c.paths);
  const exclude = withheld.map((p) => `:(top,exclude,literal)${p}`);
  const show = (flags: string[], scope: string[]) =>
    range === "unstaged"
      ? git(cwd, "diff-files", "--no-color", "--submodule=short", "--src-prefix=a/", "--dst-prefix=b/", ...flags, ...scope)
      : git(cwd, ...DIFF, ...flags, ...range, ...scope);
  // `diff-files` also reports files that were merely touched, so name the edited ones.
  const only = range === "unstaged" ? found.map((c) => `:(top,literal)${c.paths[0]}`) : [":(top)"];
  let body: string;
  try {
    const stats = show(["--numstat", "--summary"], ["--", ...only]);
    const patch = show(["--patch"], ["--", ...only, ...exclude]);
    body = `### Stats (added, removed, file)\n${stats}\n### Patch\n${patch || "no content shown"}`;
  } catch (error) {
    // Usually a diff larger than the output limit. Say so rather than show part.
    const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
    body = `DIFF NOT SHOWN: Git failed (${reason}). Review these files directly.`;
  }
  const notes = withheld.map((p) => `Content withheld (may hold credentials): ${quote(p)}`);
  return [lines(title, statusLines(found)), ...notes, sanitize(redact(body))].join("\n");
}

function parentDrift(w: Workspace, workerPaths: Set<string>, reviewed: string): string {
  try {
    const head = git(w.parent, "rev-parse", "--verify", "HEAD^{commit}");
    const commits = git(w.parent, "log", "--no-show-signature", "--format=%H %s", `${w.base}..${head}`, "--");
    const contained = git(w.parent, "rev-list", "--max-count=1", w.base, "--not", head) === "";
    const committed = changes(w.parent, [w.base, head]).flatMap((c) => c.paths);
    const pending = [
      ...changes(w.parent, ["--cached"]).flatMap((c) => c.paths),
      ...unstagedChanges(w.parent).flatMap((c) => c.paths),
      ...list(w.parent, "ls-files", "--others", "--exclude-standard", "-z"),
    ];
    const overlaps = [...new Set([...committed, ...pending])].filter((p) => workerPaths.has(p)).sort();
    // A correction may have merged the current parent and reverted one of
    // its changes. The original base diff alone would hide that reversal.
    const relative = head !== w.base && head !== reviewed && git(w.parent, "rev-list", "--max-count=1", head, "--not", reviewed) === ""
      ? detail(w.parent, "Fast-forward diff from current parent", [head, reviewed], changes(w.parent, [head, reviewed])) : "";
    return [
      `## Parent\nHEAD ${head}${head === w.base ? " (unchanged since base)" : " (moved since base)"}`,
      contained ? "" : "WARNING: the parent no longer contains the base commit.",
      lines("Parent commits since base", commits ? sanitize(redact(commits)).split("\n") : []),
      lines("Parent uncommitted paths", [...new Set(pending)].map(quote)),
      lines("Overlapping paths (changed by worker and parent)", overlaps.map(quote)),
      relative,
    ]
      .filter(Boolean)
      .join("\n");
  } catch (error) {
    const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
    return `## Parent\nUNKNOWN: drift and overlaps could not be checked (${sanitize(redact(reason))}).`;
  }
}

/**
 * Evidence for the worker's checkout. `offset` pages through `text`; each call
 * reads the checkout again, so restart at 0 if `head` changes between pages.
 * `clean` means everything is committed and may be verified. `paths` holds the
 * raw names of every file the worker changed, committed or not.
 */
export function inspect(w: Workspace, offset = 0): { head: string; clean: boolean; text: string; paths: string[] } {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("offset must be a non-negative integer");
  validateWorkspace(w);
  const head = git(w.path, "rev-parse", "--verify", "HEAD^{commit}");
  const net = changes(w.path, [w.base, head]);
  const staged = changes(w.path, ["--cached"]);
  const unstaged = unstagedChanges(w.path);
  const untracked = list(w.path, "ls-files", "--others", "--exclude-standard", "-z");
  // Git reports edits to these as clean.
  const hidden = list(w.path, "ls-files", "-v", "-z").filter((l) => /^[a-zS] /.test(l)).map((l) => l.slice(2));

  let refusal: string | undefined;
  try {
    requireClean(w.path, false);
  } catch (error) {
    refusal = error instanceof Error ? error.message : String(error);
  }
  const clean = !refusal && !staged.length && !unstaged.length && !untracked.length && !hidden.length;

  const paths = [
    ...new Set([...[...net, ...staged, ...unstaged].flatMap((c) => c.paths), ...untracked, ...hidden]),
  ].sort();
  const commits = git(w.path, "log", "--no-show-signature", "--format=%H %s", `${w.base}..${head}`, "--");

  const report = [
    `# Evidence for ${quote(w.task)} by ${quote(w.owner)}\nbase ${w.base}\nhead ${head}`,
    clean
      ? "State: clean, everything is committed."
      : `State: NOT CLEAN. Do not verify until the worker commits or removes pending changes.${refusal ? `\n${sanitize(redact(refusal))}` : ""}`,
    lines("Commits", commits ? sanitize(redact(commits)).split("\n") : []),
    lines("Net changes base..head", statusLines(net)),
    lines("Staged", statusLines(staged)),
    lines("Unstaged", statusLines(unstaged)),
    lines("Untracked (not ignored; contents not read)", untracked.map(quote)),
    hidden.length ? lines("Hidden from status (assume-unchanged or skip-worktree)", hidden.map(quote)) : "",
    parentDrift(w, new Set(paths), head),
    detail(w.path, "Net diff base..head", [w.base, head], net),
    staged.length ? detail(w.path, "Staged diff", ["--cached"], staged) : "",
    unstaged.length ? detail(w.path, "Unstaged diff", "unstaged", unstaged) : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const end = Math.min(report.length, offset + PAGE);
  const more = end < report.length ? `; next offset ${end}` : "; end";
  const text = `${report.slice(offset, end)}\n[characters ${Math.min(offset, end)}-${end} of ${report.length}${more}; head ${head}]`;
  return { head, clean, text, paths };
}
