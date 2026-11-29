#!/usr/bin/env node
// Tests worklog.mjs against a temporary folder, with no network. Run: node scripts/test-worklog.mjs
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listWorklogs, restartNote, sessionNote, worklogLine } from "../worklog.mjs";

const root = mkdtempSync(join(tmpdir(), "worklog-test-"));
const put = (dir, text) => {
  mkdirSync(join(root, dir, ".agent"), { recursive: true });
  const path = join(root, dir, ".agent", "worklog.md");
  writeFileSync(path, text);
  return path;
};

let failed = 0;
const check = (name, ok, got) => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : `: got ${JSON.stringify(got)}`}`);
};

try {
  check("no workspace at all: empty, no error", listWorklogs(join(root, "missing")).length === 0);

  put("price-watcher", "# Work log: price-watcher\nUpdated: 2026-11-29 10:42\n\n## Goal\nAdd a weekly summary email.\n\n## Done\n- Query (uncommitted)\n\n## Decided\n- Mondays 07:00\n\n## Next\n- Add the schedule with add_schedule.\n- Test it.\n");
  const loose = put("mycalendar", "Fixing the E2E test, half done.\n");
  utimesSync(loose, new Date("2026-11-28T20:10:00Z"), new Date("2026-11-28T20:10:00Z"));
  put(".", `# Work log\nUpdated: 2026-11-30 08:00\n\n## Next\n${"x".repeat(300)}\n`);
  put(".sdd-worktrees", "# Work log: hidden\nUpdated: 2026-12-01 08:00\n");
  mkdirSync(join(root, "no-log"), { recursive: true });

  const list = listWorklogs(root);
  check("finds the root and two projects, not hidden folders or folders without a log", list.length === 3 && !list.some((w) => w.project === ".sdd-worktrees"), list.map((w) => w.project));
  check("newest first", list.map((w) => w.project).join(",") === ",price-watcher,mycalendar", list.map((w) => w.project));
  const pw = list.find((w) => w.project === "price-watcher");
  check("goal and next from the headings", pw.goal === "Add a weekly summary email." && pw.next === "Add the schedule with add_schedule.", pw);
  check("updated from the Updated line, in local time", new Date(pw.updated).getTime() === new Date("2026-11-29T10:42").getTime(), pw.updated);
  const mc = list.find((w) => w.project === "mycalendar");
  check("a file without headings still counts", mc.goal === null && mc.next === null, mc);
  check("updated falls back to the file's time", mc.updated === "2026-11-28T20:10:00.000Z", mc.updated);
  const rootLog = list.find((w) => w.project === null);
  check("long values are cut to 200 characters", rootLog.next.length === 200 && rootLog.next.endsWith("…"), rootLog.next.length);
  check("line: next step", worklogLine(pw).startsWith("price-watcher (updated ") && worklogLine(pw).endsWith(": next: Add the schedule with add_schedule."), worklogLine(pw));
  check("line: the workspace root", worklogLine(rootLog).startsWith("the workspace (updated "), worklogLine(rootLog));

  check("restart note without work logs", restartNote([]) === "Remote Control is running. If you had chats open, they ended when it restarted.", restartNote([]));
  const note = restartNote(list);
  check("restart note lists the work", note.includes('say "resume work in <project>"') && note.includes("\n\nUnfinished work:\n- the workspace") && note.includes("- price-watcher (updated"), note);
  const many = Array.from({ length: 7 }, (_, i) => ({ ...pw, project: `p${i}` }));
  const manyNote = restartNote(many);
  check("at most 5 listed, then 'and 2 more'", manyNote.split("\n").filter((l) => l.startsWith("- p")).length === 5 && manyNote.endsWith("- and 2 more (list_worklogs)"), manyNote);
  check("session note empty without work logs", sessionNote([]) === "");
  check("session note lists the work", sessionNote([pw]).includes("Unfinished work from earlier sessions (work logs; mention it in your first reply):\n- price-watcher"), sessionNote([pw]));
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} failed` : "\nAll passed");
process.exit(failed ? 1 : 0);
