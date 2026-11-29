// Work logs: the notes agents keep in /workspace/<project>/.agent/worklog.md while work is
// unfinished (see "Work log" in container/AGENTS.md). Read here, without an agent, for
// list_worklogs, the Remote Control message after a restart, and new sessions' MCP instructions.
// Imported by agent.mjs; importing it has no side effects.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const MAX_CHARS = 200;
const MAX_BYTES = 1024 * 1024;
const MAX_LISTED = 5;

const cut = (s) => (s && s.length > MAX_CHARS ? `${s.slice(0, MAX_CHARS - 1)}…` : s);

// The first line or list item under "## <name>", or null.
function section(text, name) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${name}`);
  if (start < 0) return null;
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line)) break;
    const value = line.replace(/^\s*(?:[-*]|\d+\.)\s+/, "").trim();
    if (value) return cut(value);
  }
  return null;
}

// One work log. Lenient: a file without the headings still counts, with goal and next null.
export function readWorklog(path, project) {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error(`not a work log: ${path}`);
  const text = readFileSync(path, "utf8");
  let updated = null;
  const stamp = text.match(/^Updated:\s*(.+)$/im)?.[1].trim();
  if (stamp) {
    const d = new Date(stamp.replace(/^(\d{4}-\d{2}-\d{2}) /, "$1T"));
    if (!Number.isNaN(d.getTime())) updated = d.toISOString();
  }
  return { project, path, updated: updated ?? stat.mtime.toISOString(), goal: section(text, "goal"), next: section(text, "next") };
}

// Every work log in the workspace: its root and each top-level folder, hidden folders (such as
// the issue flow's worktrees) left out. Newest first. Never throws.
export function listWorklogs(root = "/workspace") {
  const found = [];
  const add = (dir, project) => {
    try { found.push(readWorklog(join(dir, ".agent", "worklog.md"), project)); } catch {}
  };
  add(root, null);
  let entries = [];
  try { entries = readdirSync(root, { withFileTypes: true }); } catch {}
  for (const e of entries) if (e.isDirectory() && !e.name.startsWith(".")) add(join(root, e.name), e.name);
  return found.sort((a, b) => b.updated.localeCompare(a.updated));
}

const when = (iso) => new Date(iso).toLocaleString("sv-SE").slice(0, 16);

// "price-watcher (updated 2026-11-29 10:42): next: add the schedule"
export function worklogLine(w) {
  const what = w.next ? `: next: ${w.next}` : w.goal ? `: ${w.goal}` : "";
  return `${w.project ?? "the workspace"} (updated ${when(w.updated)})${what}`;
}

function listText(worklogs) {
  const lines = worklogs.slice(0, MAX_LISTED).map((w) => `- ${worklogLine(w)}`);
  if (worklogs.length > MAX_LISTED) lines.push(`- and ${worklogs.length - MAX_LISTED} more (list_worklogs)`);
  return lines.join("\n");
}

// The start of the "Remote Control is running" message.
export function restartNote(worklogs) {
  const head = "Remote Control is running. If you had chats open, they ended when it restarted.";
  if (!worklogs.length) return head;
  return `${head} Start a new chat and say "resume work in <project>".\n\nUnfinished work:\n${listText(worklogs)}`;
}

// Added to the MCP server's instructions, which every session gets when it connects.
export function sessionNote(worklogs) {
  if (!worklogs.length) return "";
  return `\n\nUnfinished work from earlier sessions (work logs; mention it in your first reply):\n${listText(worklogs)}`;
}
