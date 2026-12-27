// Supervises Claude Code in the container:
// - runs `claude auth login` in tmux and relays the link and code over Telegram,
//   both for the first login and whenever the login expires or stops working
// - runs `claude remote-control` in tmux, forwarding its y/n prompts and session link
// - serves a tools API on localhost for programs in /workspace (Telegram notify, config values),
//   and the same tools as an MCP server for Claude sessions
// - watches workspace apps' GitHub issues and runs the issue flow on them (sdd.mjs)
import { execFile, execFileSync, spawn } from "node:child_process";
import {
  accessSync, appendFileSync, constants, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync,
  readdirSync, readlinkSync, renameSync, closeSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { resolve as resolvePath } from "node:path";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { addr, sendMail } from "./smtp.mjs";
import { createIssueFlow } from "./sdd.mjs";
import { listWorklogs, restartNote, sessionNote, worklogLine } from "./worklog.mjs";

const execFileAsync = promisify(execFile);
const CONFIG_DIR = "/config";
const ENV_FILE = `${CONFIG_DIR}/agent.env`;
// agent.env is the one central config; the tools API serves all of it except these.
const HIDDEN_CONFIG_KEYS = new Set(["TELEGRAM_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "SMTP_PASS"]);
const TMUX_CONF = "/opt/agent/tmux.conf";
const LOGIN_REPLY_MINUTES = 30;
const HOUR = 3600_000;
const LOG_DIR = `${CONFIG_DIR}/logs`;
const AGENT_LOG = `${LOG_DIR}/agent.log`;
const AGENT_LOG_MAX_BYTES = 5 * 1024 * 1024;

// Logs to the container output and to /config/logs/agent.log, which GET /logs/agent serves.
function log(...args) {
  const line = args.join(" ");
  console.log("[agent]", line);
  try {
    if (existsSync(AGENT_LOG) && statSync(AGENT_LOG).size > AGENT_LOG_MAX_BYTES) renameSync(AGENT_LOG, `${AGENT_LOG}.1`);
    appendFileSync(AGENT_LOG, `${new Date().toLocaleString("sv-SE")} ${line}\n`);
  } catch {} // before /config/logs exists, or if /config isn't writable
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- config ----------

try {
  accessSync(CONFIG_DIR, constants.W_OK);
} catch {
  log(`${CONFIG_DIR} is not writable by uid ${process.getuid()}. On the host run: sudo chown -R ${process.getuid()}:${process.getgid()} <config folder>`);
  await new Promise(() => {});
}

mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
mkdirSync(LOG_DIR, { recursive: true });
mkdirSync(`${CONFIG_DIR}/state`, { recursive: true }); // job states and usage totals
if (!existsSync(ENV_FILE)) {
  copyFileSync("/opt/agent/agent.env.example", ENV_FILE);
  log(`Created ${ENV_FILE}. Fill in TELEGRAM_TOKEN and ALLOWED_USER_IDS, then restart the container.`);
}

// Parse KEY=value lines instead of sourcing, so the file can't run commands.
function parseEnvFile(path) {
  const values = {};
  readFileSync(path, "utf8").split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_.-]*)=(.*)$/);
    if (!m) return log(`Ignoring malformed line ${i + 1} in ${path}`);
    const quoted = m[2].trim().match(/^"(.*)"$|^'(.*)'$/);
    values[m[1]] = quoted ? (quoted[1] ?? quoted[2]) : m[2].trim();
  });
  return values;
}

Object.assign(process.env, parseEnvFile(ENV_FILE));
process.env.TZ ||= "Europe/Stockholm"; // schedules and log timestamps use this

const cfg = {
  token: process.env.TELEGRAM_TOKEN || "",
  users: (process.env.ALLOWED_USER_IDS || "").split(",").map((s) => s.trim()).filter(Boolean),
  api: (process.env.TELEGRAM_API_BASE || "https://api.telegram.org").replace(/\/$/, ""),
  name: process.env.RC_NAME || "agent",
  rcArgs: (process.env.RC_ARGS || "").split(/\s+/).filter(Boolean),
  checkMs: (Number(process.env.CHECK_INTERVAL_MINUTES) || 30) * 60_000,
  healthPingMs: (Number(process.env.HEALTH_PING_HOURS ?? 6) || 0) * HOUR,
  container: process.env.CONTAINER_NAME || "claude",
  toolsPort: Number(process.env.TOOLS_PORT) || 7777,
};

// Remote Control only works with the claude.ai login; these would take precedence over it.
for (const v of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) {
  if (process.env[v]) {
    log(`Ignoring ${v}: Remote Control needs the claude.ai login.`);
    delete process.env[v];
  }
}
// Keep the bot token out of the environment Claude's sessions inherit.
delete process.env.TELEGRAM_TOKEN;
process.env.AGENT_TOOLS_URL = `http://127.0.0.1:${cfg.toolsPort}`;

const telegram = Boolean(cfg.token && cfg.users.length);

// ---------- state ----------

const state = {
  loginActive: false, // a login flow is running
  loginRequested: false, // /login while logged out and no flow running
  rcRunning: false,
  rcRestart: false,
  rcUrl: null,
};
let pendingReply = null; // { resolve } while something waits for a Telegram reply

// ---------- telegram ----------

async function tg(method, body) {
  const res = await fetch(`${cfg.api}/bot${cfg.token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(method === "getUpdates" ? 70_000 : 15_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) {
    const err = new Error(data.description || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data.result;
}

const send = (chatId, text) =>
  tg("sendMessage", { chat_id: chatId, text, link_preview_options: { is_disabled: true } });

async function notify(text) {
  log(text);
  if (!telegram) return;
  for (const id of cfg.users) {
    await send(id, `[${cfg.name}] ${text}`).catch((e) =>
      log(`Telegram message to ${id} failed: ${e.message} (has that user sent /start to the bot?)`));
  }
}

// Resolves with { text, msg }, "restart" (/login), "loggedIn", or null on timeout.
function waitReply(ms, { resolveWhenLoggedIn = false } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(poll);
      if (pendingReply?.resolve === finish) pendingReply = null;
      resolve(value);
    };
    pendingReply = { resolve: finish };
    const timer = setTimeout(() => finish(null), ms);
    const poll = resolveWhenLoggedIn
      ? setInterval(async () => { if (await loggedIn()) finish("loggedIn"); }, 10_000)
      : null;
  });
}

const HELP = "/status - login and server state\n/screen - show what Remote Control is showing\n/login - get a new login link\n/restart - restart the Remote Control server";

async function handleMessage(msg) {
  if (!msg?.text || !msg.from) return;
  if (!cfg.users.includes(String(msg.from.id))) {
    log(`Ignoring Telegram message from user ${msg.from.id} (not in ALLOWED_USER_IDS)`);
    return;
  }
  const text = msg.text.trim();
  const cmd = text.startsWith("/") ? text.split(/[\s@]/)[0].toLowerCase() : null;

  if (cmd === "/login") {
    if (state.loginActive) pendingReply?.resolve("restart");
    else if (state.rcRunning) startRenewal("New login requested.");
    else state.loginRequested = true;
    return send(msg.chat.id, "Starting a new login. The link follows shortly.");
  }
  if (cmd === "/restart") {
    state.rcRestart = true;
    return send(msg.chat.id, "Restarting the Remote Control server.");
  }
  if (cmd === "/status") return send(msg.chat.id, await statusText());
  if (cmd === "/screen") {
    const screen = state.rcRunning ? lastLines(capture("rc"), 25) : "";
    return send(msg.chat.id, screen || "Remote Control is not running.");
  }
  if (cmd) return send(msg.chat.id, HELP);

  if (pendingReply) return pendingReply.resolve({ text, msg });
  return send(msg.chat.id, `Nothing is waiting for a reply.\n\n${HELP}`);
}

async function pollTelegram() {
  let offset = 0;
  try {
    // Skip messages sent while the container was down.
    const last = await tg("getUpdates", { offset: -1, timeout: 0 });
    if (last.length) offset = last[0].update_id + 1;
  } catch {}
  for (;;) {
    let updates;
    try {
      updates = await tg("getUpdates", { offset, timeout: 50, allowed_updates: ["message"] });
    } catch (e) {
      if (e.status === 409) log("Another program is reading this bot's messages. Use a separate bot for this container.");
      else if (e.status === 401) log("Telegram rejected TELEGRAM_TOKEN.");
      else log(`Telegram polling failed: ${e.message}`);
      await sleep(e.status === 401 ? 600_000 : 30_000);
      continue;
    }
    for (const u of updates) {
      offset = u.update_id + 1;
      await handleMessage(u.message).catch((e) => log(`Handling Telegram message failed: ${e.message}`));
    }
  }
}

// ---------- tmux ----------

const tmux = (...args) =>
  execFileSync("tmux", ["-f", TMUX_CONF, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function tmuxKill(name) {
  try { tmux("kill-session", "-t", name); } catch {}
}

function tmuxStart(name, cmd) {
  tmuxKill(name);
  tmux("new-session", "-d", "-s", name, "-x", "250", "-y", "50", "-c", "/workspace", ...cmd);
}

function paneDead(name) {
  try { return tmux("display-message", "-p", "-t", name, "#{pane_dead}").trim() === "1"; } catch { return true; }
}

function capture(name, history = false) {
  try { return tmux("capture-pane", "-p", "-J", "-t", name, ...(history ? ["-S", "-500"] : [])); } catch { return ""; }
}

function typeInto(name, text) {
  tmux("send-keys", "-t", name, "-l", text);
  tmux("send-keys", "-t", name, "Enter");
}

const lastLines = (text, n) => text.split("\n").filter((l) => l.trim()).slice(-n).join("\n");

async function waitFor(fn, ms, interval = 1000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value || Date.now() > end) return value;
    await sleep(interval);
  }
}

// ---------- claude ----------

async function authStatus() {
  try {
    const { stdout } = await execFileAsync("claude", ["auth", "status", "--json"], { timeout: 30_000 });
    return JSON.parse(stdout);
  } catch (e) {
    try { return JSON.parse(e.stdout); } catch { return { loggedIn: false }; }
  }
}

const loggedIn = async () => (await authStatus()).loggedIn === true;

async function statusText() {
  const s = await authStatus();
  const who = s.loggedIn ? `logged in as ${s.email ?? "?"} (${s.subscriptionType ?? s.authMethod})` : "not logged in";
  const rc = state.rcRunning && !paneDead("rc") ? "running" : "stopped";
  const login = state.loginActive ? "\nLogin: waiting for your code" : "";
  return `Claude: ${who}\nRemote Control: ${rc}${login}${state.rcUrl ? `\n${state.rcUrl}` : ""}`;
}

// Runs `claude auth login` and relays it over Telegram until it succeeds or the link times out.
// force: log in even if a login already exists (renewing an expiring or broken login).
// Returns true when a new login was saved.
async function loginFlow(reason, force) {
  state.loginActive = true;
  try {
    let intro = reason;
    while (force || !(await loggedIn())) {
      if (!telegram) {
        log(`${reason} Log in with: docker exec -it ${cfg.container} claude auth login`);
        return false;
      }

      tmuxStart("login", ["claude", "auth", "login", "--claudeai"]);
      const url = await waitFor(() => capture("login").match(/https:\/\/\S*authorize\S*/)?.[0], 30_000);
      if (!url) {
        await notify(`${intro}\n\nCould not start the login:\n${lastLines(capture("login", true), 5)}\n\nSend /login to try again.`);
        return false;
      }

      await notify(`${intro}\n\n1. Open this link and sign in:\n${url}\n\n2. Reply here with the code the page shows.`);
      const answer = await waitReply(LOGIN_REPLY_MINUTES * 60_000, { resolveWhenLoggedIn: !force });
      if (answer === "loggedIn") return true; // logged in another way, e.g. docker exec
      if (answer === "restart") { force = true; intro = "New login requested."; continue; }
      if (!answer) {
        await notify("The login link expired. Send /login for a new one.");
        return false;
      }

      // The code is single-use, but don't leave it lying around in the chat.
      tg("deleteMessage", { chat_id: answer.msg.chat.id, message_id: answer.msg.message_id }).catch(() => {});
      typeInto("login", answer.text);
      await waitFor(() => paneDead("login") || /Login (successful|failed)/i.test(capture("login")), 60_000);
      const out = capture("login", true);
      if (/Login successful/i.test(out) && (await loggedIn())) {
        await notify("Logged in to Claude.");
        return true;
      }
      intro = `${out.match(/Login failed[^\n]*/)?.[0] ?? lastLines(out, 3)}\n\nHere is a new link.`;
    }
    return true;
  } finally {
    tmuxKill("login");
    state.loginActive = false;
  }
}

// Renews the login while Remote Control keeps running, then restarts it on the new login.
function startRenewal(reason) {
  if (state.loginActive) return;
  loginFlow(reason, true)
    .then((ok) => {
      if (ok) {
        healthProblem = false;
        state.rcRestart = true;
      }
    })
    .catch((e) => log(`Login flow failed: ${e.message}`));
}

// Remote Control only starts in a folder whose trust question was answered.
// Claude Code records that answer per folder in .claude.json.
const CLAUDE_JSON = `${process.env.CLAUDE_CONFIG_DIR}/.claude.json`;
const WORKSPACE = "/workspace";

function readClaudeJson() {
  try { return JSON.parse(readFileSync(CLAUDE_JSON, "utf8")); } catch { return {}; }
}

const workspaceTrusted = () => readClaudeJson().projects?.[WORKSPACE]?.hasTrustDialogAccepted === true;

function trustWorkspace() {
  const config = readClaudeJson();
  config.projects ??= {};
  config.projects[WORKSPACE] = { ...config.projects[WORKSPACE], hasTrustDialogAccepted: true };
  writeFileSync(`${CLAUDE_JSON}.tmp`, JSON.stringify(config, null, 2));
  renameSync(`${CLAUDE_JSON}.tmp`, CLAUDE_JSON);
}

// Returns once /workspace is trusted.
async function ensureWorkspaceTrusted() {
  while (!workspaceTrusted()) {
    if (!telegram) {
      log(`Remote Control needs ${WORKSPACE} to be trusted. Run: docker exec -it ${cfg.container} claude  (then accept the trust question and exit)`);
      await waitFor(workspaceTrusted, Infinity, 10_000);
      return;
    }
    await notify(
      `Remote Control needs you to trust ${WORKSPACE}, your mounted repos folder. ` +
      "Claude sessions can then read and edit files and run commands there.\n\nReply yes to trust it.");
    const answer = await waitReply(7 * 24 * HOUR);
    if (answer?.text && /^y(es)?$/i.test(answer.text)) {
      trustWorkspace();
      await notify(`${WORKSPACE} is trusted. Starting Remote Control.`);
      return;
    }
    if (answer?.text) await notify("Not trusted, so Remote Control can't start. I'll ask again.");
  }
}

async function runRemoteControl() {
  state.rcRunning = true;
  state.rcUrl = null;
  tmuxStart("rc", ["claude", "remote-control", "--name", cfg.name, ...cfg.rcArgs]);
  log("Remote Control server starting.");
  let started = Date.now();
  let asked = false;
  let stuckReported = false;
  let stuckReply = null;
  let expiryHandled = false;

  try {
    for (;;) {
      await sleep(2000);
      if (state.rcRestart) return;

      if (paneDead("rc")) {
        await notify(`Remote Control server stopped:\n${lastLines(capture("rc", true), 8)}\n\nRestarting in 60 seconds.`);
        return;
      }

      const screen = capture("rc");
      const history = capture("rc", true);

      if (!state.rcUrl) {
        const url = history.match(/https:\/\/claude\.ai\/code\S*/)?.[0];
        if (url) {
          state.rcUrl = url;
          if (pendingReply && pendingReply === stuckReply) pendingReply.resolve(null);
          // Earlier chats end when Remote Control restarts: say how to pick up unfinished work.
          await notify(`${restartNote(listWorklogs(WORKSPACE))}\n\nOpen it here:\n${url}`);
        }
      }

      // No link after 30s means something on screen is waiting. Show it and relay the answer.
      if (!state.rcUrl && !asked && !stuckReported && !state.loginActive && Date.now() - started > 30_000) {
        stuckReported = true;
        await notify(
          `Remote Control hasn't shown a session link yet. Its screen:\n\n${lastLines(screen, 15)}\n\n` +
          "Reply to type an answer into it (e.g. 1, y or enter), or send /screen to look again.");
        waitReply(24 * HOUR).then((a) => {
          if (!a?.text || !state.rcRunning || paneDead("rc")) return;
          if (/^enter$/i.test(a.text)) tmux("send-keys", "-t", "rc", "Enter");
          else typeInto("rc", a.text);
          stuckReported = false; // report again if it still doesn't start
          started = Date.now();
        });
        stuckReply = pendingReply;
      }

      // Claude Code warns a few days before the login expires, and says so once it has.
      const expiry = history.match(/login expires in[^\n·]*|login expired[^\n·]*|log in again[^\n·]*/i);
      if (expiry && !expiryHandled) {
        expiryHandled = true;
        startRenewal(`Claude says: "${expiry[0].trim()}"\nRenew the login now to keep Remote Control working.`);
      }

      const prompt = /\(y\/n\)/i.test(lastLines(screen, 6));
      if (prompt && !asked && !state.loginActive) {
        asked = true;
        await notify(`Remote Control is asking:\n\n${lastLines(screen, 10)}\n\nReply y or n.`);
        waitReply(24 * HOUR).then((a) => {
          if (a?.text && state.rcRunning && !paneDead("rc")) typeInto("rc", a.text.trim().charAt(0).toLowerCase());
        });
      } else if (!prompt) {
        asked = false;
      }
    }
  } finally {
    if (!state.loginActive) pendingReply?.resolve(null);
    tmuxKill("rc");
    state.rcRunning = false;
  }
}

// ---------- watchdog ----------

let lastPing = 0;
let healthProblem = false;
const AUTH_ERROR = /log ?in|expired|auth|unauthori[sz]ed|oauth|token|\b401\b|\b403\b/i;

async function watchdog() {
  if (!state.rcRunning || state.loginActive) return;
  if (!(await loggedIn())) {
    await notify("Claude is logged out. Remote Control is stopped until you log in again.");
    state.rcRestart = true; // the main loop runs the login flow
    return;
  }
  if (!cfg.healthPingMs || Date.now() - lastPing < cfg.healthPingMs) return;
  lastPing = Date.now();
  try {
    await execFileAsync("claude", ["-p", "--model", "haiku", "Reply with just OK"], { cwd: "/tmp", timeout: 180_000 });
    if (healthProblem) await notify("Claude health check passes again.");
    healthProblem = false;
  } catch (e) {
    const out = `${e.stdout ?? ""}${e.stderr ?? ""}`.trim().slice(-300) || e.message;
    if (AUTH_ERROR.test(out)) {
      startRenewal(`Claude's login stopped working:\n${out}`);
    } else if (!healthProblem) {
      await notify(`Claude health check failed:\n${out}\n\nSend /login if this looks like a login problem.`);
    }
    healthProblem = true;
  }
}

// How the issue flow runs one step when SDD_AGENT_COMMAND isn't set: the brief arrives on
// stdin. This is the issue flow's only Claude-specific part.
const SDD_DEFAULT_AGENT_COMMAND = "claude -p --permission-mode bypassPermissions";

// ---------- tools API ----------
// Localhost only, for everything running in the container. One registry, two front doors:
// every feature is an entry in API below with a REST route (for programs in /workspace)
// and optionally an MCP tool (for Claude sessions). REST routing, the MCP tool list and
// /openapi.json are all generated from it, so no feature exists in MCP without a REST
// endpoint. Add new features as API entries.

const NOTIFY_LIMIT_PER_MINUTE = 20;
let notifyTimes = [];

async function toolsNotify({ text, title }) {
  if (!telegram) return [503, { ok: false, error: "Telegram is not configured in agent.env" }];

  const now = Date.now();
  notifyTimes = notifyTimes.filter((t) => now - t < 60_000);
  if (notifyTimes.length >= NOTIFY_LIMIT_PER_MINUTE) {
    return [429, { ok: false, error: `More than ${NOTIFY_LIMIT_PER_MINUTE} notifications a minute` }];
  }
  notifyTimes.push(now);

  const heading = title?.trim() ? `${title.trim()}\n` : "";
  const message = `[${cfg.name}] ${heading}${text.trim()}`.slice(0, 4096);
  let sent = 0;
  for (const id of cfg.users) {
    try {
      await send(id, message);
      sent++;
    } catch (e) {
      log(`Tools notify to ${id} failed: ${e.message}`);
    }
  }
  return sent ? [200, { ok: true, sent }] : [502, { ok: false, error: "Telegram did not accept the message" }];
}

function toolsConfig(key) {
  // Read the file on every request, so edits apply without a restart.
  const values = Object.fromEntries(
    Object.entries(parseEnvFile(ENV_FILE)).filter(([k]) => !HIDDEN_CONFIG_KEYS.has(k)));
  if (key === undefined) return [200, { ok: true, keys: Object.keys(values) }];
  if (HIDDEN_CONFIG_KEYS.has(key)) return [403, { ok: false, error: `${key} is not available through the tools API` }];
  return key in values
    ? [200, { ok: true, key, value: values[key] }]
    : [404, { ok: false, error: `No ${key} in agent.env` }];
}

const EMAIL_LIMIT_PER_HOUR = 30;
let emailTimes = [];
const splitList = (s) => (s ?? "").split(",").map((a) => a.trim()).filter(Boolean);

// Recipients from apps go straight into the mail headers, so accept only a plain address,
// optionally written as "Name <address>", and send to the bare address. Anything else,
// such as a CR/LF trying to add a header, is rejected.
const EMAIL_ADDRESS = /^[^\s@<>,;:"()[\]\\]+@[^\s@<>,;:"()[\]\\]+\.[^\s@<>,;:"()[\]\\]+$/;
function parseRecipient(s) {
  const named = s.match(/^[^<>"\r\n]*<([^<>\r\n]+)>$/);
  const address = (named ? named[1] : s).trim();
  return EMAIL_ADDRESS.test(address) ? address : null;
}

async function toolsEmail({ subject, text, html, to }) {
  // Read the SMTP settings on every send, so edits to agent.env apply without a restart.
  const env = parseEnvFile(ENV_FILE);
  const missing = ["SMTP_HOST", "MAIL_FROM"].filter((k) => !env[k]);
  if (missing.length) return [503, { ok: false, error: `Email is not configured: add ${missing.join(", ")} to agent.env` }];

  // The app's "to" wins; MAIL_TO is only the default.
  const asked = splitList(to ?? env.MAIL_TO);
  if (!asked.length) {
    return [400, { ok: false, error: to === undefined ? "No recipient: send \"to\", or set MAIL_TO in agent.env as the default" : "to is empty" }];
  }
  const recipients = asked.map(parseRecipient);
  const invalid = asked.filter((_, i) => !recipients[i]);
  if (invalid.length) return [400, { ok: false, error: `Not a valid email address: ${invalid.join(", ")}` }];

  // Optional: when the owner sets MAIL_ALLOWED_TO, only those addresses (and MAIL_TO) can receive mail.
  const allowList = splitList(env.MAIL_ALLOWED_TO);
  if (allowList.length) {
    const allowed = new Set([...allowList, ...splitList(env.MAIL_TO)].map((a) => addr(a).toLowerCase()));
    const blocked = recipients.filter((r) => !allowed.has(r.toLowerCase()));
    if (blocked.length) return [403, { ok: false, error: `Not in MAIL_ALLOWED_TO: ${blocked.join(", ")}` }];
  }

  const now = Date.now();
  emailTimes = emailTimes.filter((t) => now - t < HOUR);
  if (emailTimes.length >= EMAIL_LIMIT_PER_HOUR) {
    return [429, { ok: false, error: `More than ${EMAIL_LIMIT_PER_HOUR} emails an hour` }];
  }
  emailTimes.push(now);

  try {
    await sendMail(
      { host: env.SMTP_HOST, port: Number(env.SMTP_PORT) || 587, user: env.SMTP_USER, pass: env.SMTP_PASS, helo: "agent-container" },
      { from: env.MAIL_FROM, to: recipients, subject: subject.trim(), text, html: html || undefined },
    );
  } catch (e) {
    log(`Email failed: ${e.message}`);
    return [502, { ok: false, error: `Sending failed: ${e.message}` }];
  }
  return [200, { ok: true, to: recipients }];
}

// ---------- schedules ----------
// Jobs live in /config/schedules.json. The agent writes a crontab from it that runs
// `agent-run <name>` for each job, and supercronic (started below) runs that crontab.
// agent-run writes /config/logs/<name>.log and /config/state/<name>.json.

const SCHEDULES_FILE = `${CONFIG_DIR}/schedules.json`;
const STATE_DIR = `${CONFIG_DIR}/state`;
const CRONTAB = "/tmp/agent-crontab";
const WORKSPACE_DIR = "/workspace";
const JOB_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
// Five cron fields, or a shorthand. Supercronic also accepts six or seven fields (seconds,
// years), but then a field can't be told apart from the command, so only five are allowed.
const CRON = /^(@(yearly|annually|monthly|weekly|daily|midnight|hourly)|\S+( \S+){4})$/;

let supercronic = null;
let stopping = false;

function readJobs() {
  try { return JSON.parse(readFileSync(SCHEDULES_FILE, "utf8")).jobs ?? []; } catch { return []; }
}

function writeJobs(jobs) {
  writeFileSync(`${SCHEDULES_FILE}.tmp`, JSON.stringify({ jobs }, null, 2));
  renameSync(`${SCHEDULES_FILE}.tmp`, SCHEDULES_FILE);
  writeCrontab(jobs);
}

function writeCrontab(jobs = readJobs()) {
  const lines = jobs.map((j) => `${j.cron} /usr/local/bin/agent-run ${j.name}`);
  writeFileSync(CRONTAB, `# Generated from ${SCHEDULES_FILE} by the agent. Don't edit.\n${lines.join("\n")}\n`);
  try { supercronic?.kill("SIGUSR2"); } catch {} // supercronic re-reads its crontab on SIGUSR2
}

function jobState(name) {
  try { return JSON.parse(readFileSync(`${STATE_DIR}/${name}.json`, "utf8")); } catch { return {}; }
}

function jobRunning(name) {
  const s = jobState(name);
  if (!s.running || !s.pid) return false;
  try { process.kill(s.pid, 0); return true; } catch { return false; }
}

// No job can be running when the container starts; clear what an interrupted run left behind,
// so its old pid isn't mistaken for a running job.
function clearStaleJobStates() {
  for (const job of readJobs()) {
    const s = jobState(job.name);
    if (!s.running) continue;
    writeFileSync(`${STATE_DIR}/${job.name}.json`, JSON.stringify({ ...s, running: false, pid: null, lastInterrupted: true }, null, 2));
    log(`Job ${job.name} was interrupted by a container restart.`);
  }
}

// Runs supercronic for the life of the container, restarting it if it stops.
function startScheduler() {
  writeCrontab();
  supercronic = spawn("supercronic", ["-quiet", CRONTAB], { stdio: ["ignore", "pipe", "pipe"], env: process.env });
  // Decode as a stream, so a character split across two chunks stays intact
  supercronic.stdout.setEncoding("utf8");
  supercronic.stderr.setEncoding("utf8");
  const forward = (chunk) => chunk.split("\n").filter(Boolean).forEach((l) => log(`[cron] ${l}`));
  supercronic.stdout.on("data", forward);
  supercronic.stderr.on("data", forward);
  supercronic.on("exit", (code) => {
    supercronic = null;
    if (stopping) return;
    log(`supercronic stopped (code ${code}); restarting in 10 seconds.`);
    setTimeout(startScheduler, 10_000);
  });
  log(`Scheduler started with ${readJobs().length} job(s), time zone ${process.env.TZ}.`);
}

async function cronIsValid(cron) {
  const file = `/tmp/agent-crontab-test-${process.pid}`;
  writeFileSync(file, `${cron} true\n`);
  try {
    await execFileAsync("supercronic", ["-test", file], { timeout: 10_000 });
    return null;
  } catch (e) {
    const out = (e.stderr || e.stdout || e.message).toString();
    return out.match(/msg="([^"]*)"/)?.[1].replace(/ \(use -debug.*$/, "") ?? out.trim().split("\n").pop();
  } finally {
    try { unlinkSync(file); } catch {}
  }
}

const describeJob = (j) => ({ ...j, ...jobState(j.name), running: jobRunning(j.name), log: `/logs/${j.name}` });

function toolsListSchedules() {
  return [200, { ok: true, timeZone: process.env.TZ, jobs: readJobs().map(describeJob) }];
}

async function toolsAddSchedule({ name, cron, command, cwd = WORKSPACE_DIR, notify = "failure", timeoutMinutes = 60 }) {
  if (!JOB_NAME.test(name) || name === "agent") {
    return [400, { ok: false, error: "name must be lowercase letters, digits and hyphens (max 40), and not \"agent\"" }];
  }
  cron = cron.trim().replace(/\s+/g, " ");
  if (!CRON.test(cron)) {
    return [400, { ok: false, error: 'cron must have five fields, e.g. "0 7 * * *" (07:00 every day) or "*/15 * * * *" (every 15 minutes), or be @daily, @hourly and so on' }];
  }
  const cronError = await cronIsValid(cron);
  if (cronError) return [400, { ok: false, error: `Invalid cron "${cron}": ${cronError}` }];

  const dir = resolvePath(WORKSPACE_DIR, cwd);
  if (dir !== WORKSPACE_DIR && !dir.startsWith(`${WORKSPACE_DIR}/`)) {
    return [400, { ok: false, error: `cwd must be inside ${WORKSPACE_DIR}` }];
  }
  let isDir = false;
  try { isDir = statSync(dir).isDirectory(); } catch {}
  if (!isDir) return [400, { ok: false, error: `cwd ${dir} doesn't exist` }];
  if (timeoutMinutes < 1 || timeoutMinutes > 24 * 60) {
    return [400, { ok: false, error: "timeoutMinutes must be between 1 and 1440" }];
  }

  const jobs = readJobs();
  const existing = jobs.find((j) => j.name === name);
  const job = {
    name, cron, command, cwd: dir, notify, timeoutMinutes,
    createdAt: existing?.createdAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  writeJobs([...jobs.filter((j) => j.name !== name), job]);
  log(`Schedule ${existing ? "updated" : "added"}: ${name} (${cron}) runs "${command}" in ${dir}`);
  return [200, { ok: true, updated: Boolean(existing), job: describeJob(job) }];
}

function toolsRemoveSchedule({ name }) {
  const jobs = readJobs();
  if (!jobs.some((j) => j.name === name)) return [404, { ok: false, error: `No scheduled job named ${name}` }];
  writeJobs(jobs.filter((j) => j.name !== name));
  try { unlinkSync(`${STATE_DIR}/${name}.json`); } catch {}
  log(`Schedule removed: ${name}`);
  return [200, { ok: true, removed: name }];
}

function toolsRunSchedule({ name }) {
  if (!readJobs().some((j) => j.name === name)) return [404, { ok: false, error: `No scheduled job named ${name}` }];
  if (jobRunning(name)) return [409, { ok: false, error: `${name} is already running` }];
  const child = spawn("/usr/local/bin/agent-run", [name], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, AGENT_RUN_TRIGGER: "manual" },
  });
  child.unref();
  log(`Schedule ${name} started manually.`);
  return [200, { ok: true, started: name, log: `/logs/${name}` }];
}

// ---------- logs ----------

const LOG_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

function toolsListLogs() {
  const logs = readdirSync(LOG_DIR)
    .filter((f) => f.endsWith(".log"))
    .map((f) => {
      const s = statSync(`${LOG_DIR}/${f}`);
      return { name: f.slice(0, -4), bytes: s.size, modified: s.mtime.toISOString() };
    })
    .sort((a, b) => b.modified.localeCompare(a.modified));
  return [200, { ok: true, logs }];
}

// Reads only the end of the file, so large logs stay cheap.
function tailFile(path, lines) {
  const size = statSync(path).size;
  const bytes = Math.min(size, Math.max(64 * 1024, lines * 400));
  const buf = Buffer.alloc(bytes);
  const fd = openSync(path, "r");
  try { readSync(fd, buf, 0, bytes, size - bytes); } finally { closeSync(fd); }
  const all = buf.toString("utf8").split("\n");
  if (bytes < size) all.shift(); // the first line is probably cut off
  if (all.at(-1) === "") all.pop();
  return all.slice(-lines);
}

function toolsGetLog({ name, lines = 100 }) {
  if (!LOG_NAME.test(name)) return [400, { ok: false, error: "name must be a log name from GET /logs" }];
  if (lines < 1 || lines > 5000) return [400, { ok: false, error: "lines must be between 1 and 5000" }];
  const path = `${LOG_DIR}/${name}.log`;
  if (!existsSync(path)) return [404, { ok: false, error: `No log named ${name}. GET /logs lists them.` }];
  const text = tailFile(path, lines);
  return [200, { ok: true, name, lines: text.length, text: text.join("\n") }];
}

// ---------- usage ----------
// Every API and MCP call is recorded with who made it, so before an endpoint is deprecated
// we know who still uses it. Callers are identified two ways: an optional X-Agent-Client
// header naming the app, and automatically through /proc: the process on the other end of
// the localhost connection, its folder (so its project in /workspace) and its scheduled job.
// Each call is appended to /config/logs/usage.log; per-caller totals are kept for good in
// /config/state/usage.json.

const USAGE_LOG = `${LOG_DIR}/usage.log`;
const USAGE_FILE = `${STATE_DIR}/usage.json`;
let usage = null; // { "<operation>": { "<caller key>": { ...caller, count, first, last } } }
let usageSaveTimer = null;

function describeProcess(pid) {
  const read = (f) => { try { return readFileSync(`/proc/${pid}/${f}`, "utf8"); } catch { return ""; } };
  let cwd = null;
  try { cwd = readlinkSync(`/proc/${pid}/cwd`); } catch {}
  const argv = read("cmdline").split("\0").filter(Boolean);
  // "node /usr/local/bin/agent-tools ..." reads better as "agent-tools ..."
  const shown = argv[0]?.endsWith("node") && argv[1] ? argv.slice(1) : argv;
  const program = shown[0]?.split("/").pop() ?? read("comm").trim();
  const job = read("environ").split("\0").find((v) => v.startsWith("AGENT_JOB_NAME="))?.slice(15) || null;
  const project = cwd?.startsWith(`${WORKSPACE_DIR}/`) ? cwd.slice(WORKSPACE_DIR.length + 1).split("/")[0] : null;
  // Only the program and its first argument (e.g. "node app.mjs"): later arguments can hold
  // message text or secrets, which don't belong in the usage log.
  return { pid: Number(pid), program, command: [program, shown[1]].filter(Boolean).join(" ").slice(0, 120), cwd, project, job };
}

// Finds the process that owns the client end of a localhost connection.
function callerProcess(socket) {
  try {
    const local = `0100007F:${socket.remotePort.toString(16).toUpperCase().padStart(4, "0")}`;
    const row = readFileSync("/proc/net/tcp", "utf8").split("\n").map((l) => l.trim().split(/\s+/)).find((f) => f[1] === local);
    if (!row) return null;
    const target = `socket:[${row[9]}]`;
    for (const pid of readdirSync("/proc")) {
      if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
      let fds;
      try { fds = readdirSync(`/proc/${pid}/fd`); } catch { continue; }
      for (const fd of fds) {
        try { if (readlinkSync(`/proc/${pid}/fd/${fd}`) === target) return describeProcess(pid); } catch {}
      }
    }
  } catch {}
  return null;
}

function identifyCaller(req) {
  const header = req.headers["x-agent-client"];
  const client = typeof header === "string" && header.trim() ? header.trim().slice(0, 80) : null;
  const proc = callerProcess(req.socket);
  return {
    client,
    job: proc?.job ?? null,
    project: proc?.project ?? null,
    program: proc?.program ?? "unknown",
    command: proc?.command ?? null,
    cwd: proc?.cwd ?? null,
  };
}

const callerLabel = (c) =>
  [c.client, c.job && `job ${c.job}`, c.project ?? c.cwd, c.program].filter(Boolean).join(" · ");

function loadUsage() {
  if (usage) return usage;
  try { usage = JSON.parse(readFileSync(USAGE_FILE, "utf8")); } catch { usage = {}; }
  return usage;
}

function recordUsage(route, via, caller, status) {
  const now = new Date().toISOString();
  const operation = route.id;
  try {
    if (existsSync(USAGE_LOG) && statSync(USAGE_LOG).size > AGENT_LOG_MAX_BYTES) renameSync(USAGE_LOG, `${USAGE_LOG}.1`);
    appendFileSync(USAGE_LOG, JSON.stringify({ time: now, operation, version: route.version, via, status, ...caller }) + "\n");
  } catch {}

  const key = [caller.client, caller.job, caller.project ?? caller.cwd, caller.program, via].join("|");
  const byCaller = (loadUsage()[operation] ??= {});
  const entry = (byCaller[key] ??= {
    client: caller.client, job: caller.job, project: caller.project, cwd: caller.cwd, program: caller.program, via, count: 0, first: now,
  });
  entry.count++;
  entry.last = now;
  entry.lastCommand = caller.command;
  entry.lastStatus = status;
  clearTimeout(usageSaveTimer);
  usageSaveTimer = setTimeout(saveUsage, 5_000);
}

function saveUsage() {
  if (!usage) return;
  try {
    writeFileSync(`${USAGE_FILE}.tmp`, JSON.stringify(usage, null, 2));
    renameSync(`${USAGE_FILE}.tmp`, USAGE_FILE);
  } catch (e) {
    log(`Could not save usage: ${e.message}`);
  }
}

function toolsGetUsage({ operation }) {
  const all = loadUsage();
  const routes = API.filter((r) => !operation || r.id === operation);
  if (operation && !routes.length) return [404, { ok: false, error: `No operation ${operation}. GET / lists them.` }];
  const operations = routes.map((r) => {
    const callers = Object.values(all[r.id] ?? {})
      .map((c) => ({ caller: callerLabel(c), ...c }))
      .sort((a, b) => b.last.localeCompare(a.last));
    return {
      operation: r.id,
      method: r.method,
      path: r.path,
      version: r.version,
      ...(r.deprecated && { deprecated: r.deprecated }),
      calls: callers.reduce((n, c) => n + c.count, 0),
      callers,
    };
  });
  return [200, { ok: true, operations }];
}

// Each entry: id (OpenAPI operationId and MCP tool name), method, path ({name} segments are
// path parameters), summary, input (JSON Schema properties; path parameters plus the JSON
// body for POST, or query parameters otherwise), required, response (properties returned
// besides ok), run(input) -> [status, body], mcp ({ description, result(body) -> text }) to
// also expose it as an MCP tool, and deprecated ("use <id> instead") once a newer version
// replaces it.
//
// COMPATIBILITY RULES. Programs and agents depend on these endpoints and tools, so an
// existing one must never break. On pull requests, CI compares /openapi.json with main's
// using scripts/check-api.mjs.
// - Allowed: new endpoints, new optional inputs, new response fields, new enum values,
//   accepting input that used to be rejected.
// - Not allowed on an existing endpoint or tool: removing or renaming it, its inputs or its
//   response fields; changing a type; making an optional input required; removing enum
//   values; changing what a field means.
// - For a breaking change, add a new entry under /v2/... (id e.g. "email_v2") next to the
//   old one, and mark the old one deprecated. GET /usage shows who still calls it; remove it
//   only once nothing does, and only when the owner has confirmed it.

const issueFlow = createIssueFlow({
  log,
  notify: async (title, text) => {
    const [status, body] = await toolsNotify({ title, text });
    if (status !== 200) log(`Issue flow notification not sent (${body.error}): ${text}`);
  },
  // Read on every check, so edits to the SDD_* keys apply without a restart.
  settings: () => { try { return parseEnvFile(ENV_FILE); } catch { return {}; } },
  defaultAgentCommand: SDD_DEFAULT_AGENT_COMMAND,
});

// Which build is running: written into the image at build time (see the Dockerfile). Outside
// the image, or for an older image, the fields are null.
function versionInfo() {
  let v = {};
  try { v = JSON.parse(readFileSync(new URL("./version.json", import.meta.url), "utf8")); } catch {}
  const commit = v.commit && v.commit !== "unknown" ? v.commit : null;
  return {
    commit,
    shortCommit: commit?.slice(0, 7) ?? null,
    ref: v.ref ?? null,
    builtAt: v.builtAt ?? null,
    commitUrl: commit && v.source ? `${v.source}/commit/${commit}` : null,
    agentTool: v.agentTool ?? null,
  };
}

const API = [
  {
    id: "health",
    method: "GET",
    path: "/health",
    summary: "Check the service is up, and whether Telegram is configured.",
    response: { telegram: { type: "boolean" } },
    run: () => [200, { ok: true, telegram }],
  },
  {
    id: "get_version",
    method: "GET",
    path: "/version",
    summary: "Which build of the container is running: the git commit it was built from, the branch, when it was built, and the agent tool's version.",
    response: {
      commit: { type: ["string", "null"], description: "Full commit id, or null if the image was built without one" },
      shortCommit: { type: ["string", "null"] },
      ref: { type: ["string", "null"], description: "Branch the image was built from" },
      builtAt: { type: ["string", "null"], description: "Build time, ISO 8601" },
      commitUrl: { type: ["string", "null"] },
      agentTool: { type: ["object", "null"], description: "The agent tool in the image: { name, version }" },
    },
    run: () => [200, { ok: true, ...versionInfo() }],
    mcp: {
      description: "Which version of the container is running: the commit it was built from, the branch, the build time and the agent tool's version. Use it when the owner asks which version is running.",
      result: (b) => [
        `Commit: ${b.commit ?? "unknown (built without a commit id)"}`,
        b.commitUrl && `Link: ${b.commitUrl}`,
        b.ref && `Branch: ${b.ref}`,
        b.builtAt && `Built: ${b.builtAt}`,
        b.agentTool && `Agent tool: ${b.agentTool.name} ${b.agentTool.version}`,
      ].filter(Boolean).join("\n"),
    },
  },
  {
    id: "list_worklogs",
    method: "GET",
    path: "/worklogs",
    summary: "Unfinished work recorded in work logs (/workspace/<project>/.agent/worklog.md): project, last update, goal and next step, newest first.",
    response: { worklogs: { type: "array", items: { type: "object" }, description: "{ project (null for the workspace root), path, updated, goal, next }" } },
    run: () => [200, { ok: true, worklogs: listWorklogs(WORKSPACE) }],
    mcp: {
      description: "List unfinished work recorded in projects' work logs. Use it when the owner asks what's unfinished, or to resume work after a lost session.",
      result: (b) => b.worklogs.map((w) => `${worklogLine(w)}\n  ${w.path}`).join("\n") || "No unfinished work recorded.",
    },
  },
  {
    id: "notify",
    method: "POST",
    path: "/notify",
    summary: `Send a Telegram message to the owner. At most ${NOTIFY_LIMIT_PER_MINUTE} a minute.`,
    input: {
      text: { type: "string", description: "The message" },
      title: { type: "string", description: "Optional first line, such as the program or task name" },
    },
    required: ["text"],
    response: { sent: { type: "integer", description: "Number of Telegram users the message reached" } },
    run: toolsNotify,
    mcp: {
      description: `Send a Telegram message to the owner's phone. For results or events the owner asked to hear about, not progress or debugging. At most ${NOTIFY_LIMIT_PER_MINUTE} a minute.`,
      result: (body) => `Sent to ${body.sent} Telegram user(s).`,
    },
  },
  {
    id: "email",
    method: "POST",
    path: "/email",
    summary: `Send an email from the owner's configured mail account, to 'to' or, when it's left out, to MAIL_TO. If the owner set MAIL_ALLOWED_TO, only those addresses can receive mail. At most ${EMAIL_LIMIT_PER_HOUR} an hour.`,
    input: {
      subject: { type: "string", description: "Subject line" },
      text: { type: "string", description: "Plain-text body. Also shown by mail apps that don't display HTML." },
      html: { type: "string", description: "Optional HTML body" },
      to: { type: "string", description: "Optional comma-separated recipients, e.g. \"a@example.com, Name <b@example.com>\". Defaults to MAIL_TO." },
    },
    required: ["subject", "text"],
    response: { to: { type: "array", items: { type: "string" }, description: "Addresses the mail was sent to" } },
    run: toolsEmail,
    mcp: {
      description: "Send an email. Use it for longer content the owner wants by mail, such as reports, digests or summaries; use notify for short alerts. Goes to the owner's default address (MAIL_TO) unless 'to' is given. Only send to other people when the owner asked for it.",
      result: (body) => `Sent to ${body.to.join(", ")}.`,
    },
  },
  {
    id: "list_schedules",
    method: "GET",
    path: "/schedules",
    summary: "List scheduled jobs with their last run: start, end, exit code, duration, and whether one is running now.",
    response: { timeZone: { type: "string" }, jobs: { type: "array", items: { type: "object" } } },
    run: toolsListSchedules,
    mcp: {
      description: "List the container's scheduled jobs and how their last run went.",
      result: (body) => JSON.stringify(body, null, 2),
    },
  },
  {
    id: "add_schedule",
    method: "POST",
    path: "/schedules",
    summary: "Add a scheduled job, or replace the one with the same name. Runs `command` with sh in `cwd` on the `cron` schedule, in the container's time zone (TZ, default Europe/Stockholm).",
    input: {
      name: { type: "string", description: "Job name: lowercase letters, digits and hyphens, e.g. mynewsfeed-morning. Also the log name." },
      cron: { type: "string", description: 'Five cron fields (minute hour day month weekday), e.g. "0 7 * * *" for 07:00 daily or "*/15 * * * *" for every 15 minutes, or @daily, @hourly' },
      command: { type: "string", description: "Shell command, e.g. ./run.sh or node src/index.js" },
      cwd: { type: "string", description: "Folder to run in, inside /workspace, e.g. /workspace/myNewsFeed. Default /workspace." },
      notify: { type: "string", enum: ["failure", "always", "never"], description: "When to send a Telegram message about a run. Default failure." },
      timeoutMinutes: { type: "integer", description: "Stop a run after this many minutes. Default 60." },
    },
    required: ["name", "cron", "command"],
    response: { updated: { type: "boolean" }, job: { type: "object" } },
    run: toolsAddSchedule,
    mcp: {
      description: "Schedule a command to run regularly in the container, e.g. a project's script every morning. Replaces an existing job with the same name. Test it with run_schedule and read the result with get_log.",
      result: (body) => `${body.updated ? "Updated" : "Added"} ${body.job.name}: ${body.job.cron} runs "${body.job.command}" in ${body.job.cwd}.`,
    },
  },
  {
    id: "remove_schedule",
    method: "DELETE",
    path: "/schedules/{name}",
    summary: "Remove a scheduled job. Its log is kept.",
    input: { name: { type: "string", description: "Job name" } },
    required: ["name"],
    response: { removed: { type: "string" } },
    run: toolsRemoveSchedule,
    mcp: { description: "Remove a scheduled job. Its log is kept.", result: (body) => `Removed ${body.removed}.` },
  },
  {
    id: "run_schedule",
    method: "POST",
    path: "/schedules/{name}/run",
    summary: "Start a scheduled job now, in the background, e.g. to test it. 409 if it's already running. Follow it with GET /logs/{name}.",
    input: { name: { type: "string", description: "Job name" } },
    required: ["name"],
    response: { started: { type: "string" }, log: { type: "string" } },
    run: toolsRunSchedule,
    mcp: {
      description: "Run a scheduled job now, in the background, e.g. to test it. Check the result with get_log and list_schedules.",
      result: (body) => `Started ${body.started}. Read its output with get_log name=${body.started}.`,
    },
  },
  {
    id: "list_logs",
    method: "GET",
    path: "/logs",
    summary: "List the container's logs: agent (logins, Remote Control, scheduler) and one per scheduled job.",
    response: { logs: { type: "array", items: { type: "object" } } },
    run: toolsListLogs,
    mcp: {
      description: "List the container's logs: 'agent' (logins, Remote Control, scheduler) and one per scheduled job. Read one with get_log.",
      result: (body) => body.logs.map((l) => `${l.name}  ${l.bytes} bytes  ${l.modified}`).join("\n") || "(no logs yet)",
    },
  },
  {
    id: "get_log",
    method: "GET",
    path: "/logs/{name}",
    summary: "Read the end of a log, e.g. /logs/agent?lines=200 or a scheduled job's log by its name.",
    input: {
      name: { type: "string", description: "Log name from GET /logs: 'agent' or a job name" },
      lines: { type: "integer", description: "How many lines from the end. Default 100, max 5000." },
    },
    required: ["name"],
    response: { name: { type: "string" }, lines: { type: "integer" }, text: { type: "string" } },
    run: toolsGetLog,
    mcp: {
      description: "Read the end of a container log, to troubleshoot a scheduled job (its name) or the container itself ('agent').",
      result: (body) => body.text || "(the log is empty)",
    },
  },
  {
    id: "get_usage",
    method: "GET",
    path: "/usage",
    summary: "Who calls which endpoint or MCP tool: per operation, each caller (client header, scheduled job, project folder, program) with call count and first and last use.",
    input: { operation: { type: "string", description: "Only this operation, e.g. email. Default all." } },
    response: { operations: { type: "array", items: { type: "object" } } },
    run: toolsGetUsage,
    mcp: {
      description: "See which apps, jobs and agents call each tools-service endpoint, how often and when last. Use it before changing or deprecating an endpoint.",
      result: (body) => body.operations
        .map((o) => `${o.operation} (${o.method} ${o.path}${o.deprecated ? ", deprecated" : ""}): ${o.calls} call(s)` +
          o.callers.map((c) => `\n  ${c.caller} via ${c.via}: ${c.count}, last ${c.last}`).join(""))
        .join("\n"),
    },
  },
  {
    id: "issue_flow_status",
    method: "GET",
    path: "/issue-flow",
    summary: "The issue flow: watched apps, their open issues in the flow with step, status and last run, the run going now and queued, and runs today against the caps.",
    response: {
      apps: { type: "array", items: { type: "object" } },
      runsToday: { type: "integer" },
      maxRunsPerDay: { type: "integer" },
      maxRunsPerIssue: { type: "integer" },
      checkMinutes: { type: "integer" },
      running: { type: "object", description: "The agent run going now, or null" },
      queued: { type: "array", items: { type: "object" } },
    },
    run: () => issueFlow.status(),
    mcp: {
      description: "Show the issue flow: which workspace apps have it on, and where each of their open issues stands (step, status, last run). Use it when the owner asks what's going on with their issues.",
      result: (body) => !body.apps.length ? "The issue flow isn't on for any app." : [
        `Runs today: ${body.runsToday}/${body.maxRunsPerDay}. Checks every ${body.checkMinutes} min.`,
        body.running ? `Running: ${body.running.app} #${body.running.issue} (${body.running.kind}) since ${body.running.since}` : "Nothing running.",
        ...body.apps.map((a) => `\n${a.app} (${a.repo}, implemented by ${a.implementer ?? "agent"}), last check ${a.lastCheck ?? "not yet"}:` +
          (a.issues.map((i) => `\n  #${i.issue} ${i.title}: ${i.step}, ${i.status} (${i.runs} run(s)) ${i.url}${i.blocked?.howToContinue ? `\n    ${i.blocked.howToContinue}` : ""}`).join("") || "\n  no open issues in the flow")),
      ].join("\n"),
    },
  },
  {
    id: "enable_issue_flow",
    method: "POST",
    path: "/issue-flow/apps",
    summary: "Turn the issue flow on for a workspace app: its GitHub issues are taken through the SDD playbook automatically. Reads the repo from the folder's origin remote and creates the labels sdd and \"sdd: blocked\".",
    input: {
      app: { type: "string", description: "Folder name in /workspace, e.g. price-watcher" },
      implementer: { type: "string", enum: ["agent", "copilot"], description: "Who implements approved specs: the container's agent (default), or GitHub Copilot's coding agent, which needs a Copilot plan with it enabled. Specs are always written by the container's agent. Calling again changes it." },
    },
    required: ["app"],
    response: { updated: { type: "boolean" }, app: { type: "object" } },
    run: (input) => issueFlow.enable(input),
    mcp: {
      description: "Turn the issue flow on for a workspace app (\"turn on the issue flow for price-watcher\"). New issues by the owner in its GitHub repo then get triaged, specced and implemented step by step, with the owner approving each step on GitHub. The app needs a GitHub origin remote. Set implementer to copilot only when the owner asks for GitHub Copilot to do the implementation.",
      result: (body) => `The issue flow is on for ${body.app.app} (${body.app.repo}), implemented by ${body.app.implementer === "copilot" ? "GitHub Copilot" : "the container's agent"}. New issues there are picked up at the next check; issues opened earlier start when they get the sdd label.`,
    },
  },
  {
    id: "disable_issue_flow",
    method: "DELETE",
    path: "/issue-flow/apps/{app}",
    summary: "Turn the issue flow off for a workspace app. Its issues, comments and state are kept.",
    input: { app: { type: "string", description: "Folder name in /workspace" } },
    required: ["app"],
    response: { removed: { type: "string" } },
    run: (input) => issueFlow.disable(input),
    mcp: { description: "Turn the issue flow off for a workspace app.", result: (body) => `The issue flow is off for ${body.removed}.` },
  },
  {
    id: "check_issue_flow",
    method: "POST",
    path: "/issue-flow/check",
    summary: "Check GitHub for the issue flow now instead of at the next interval, and return what it decided per issue. Runs that are due start in the background. 409 if a check is already going.",
    input: { app: { type: "string", description: "Only this app. Default all." } },
    response: {
      decisions: { type: "array", items: { type: "object" } },
      waiting: { type: "array", items: { type: "object" }, description: "Issues waiting for the owner's answer or blocked, with how to continue, whether or not anything changed" },
    },
    run: (input) => issueFlow.checkNow(input),
    mcp: {
      description: "Check the watched apps' GitHub issues now instead of waiting for the next interval, e.g. right after the owner approved a step or to test the flow.",
      result: (body) => [
        body.decisions.map((d) => `${d.app}${d.issue ? ` #${d.issue}` : ""}: ${d.decision}`).join("\n") || "Nothing changed.",
        ...(body.waiting ?? []).map((w) => `Still ${w.kind === "question" ? "waiting for your answer" : "blocked"}: ${w.app} #${w.issue}: ${w.reason}. ${w.howToContinue} ${w.url}`),
      ].join("\n"),
    },
  },
  {
    id: "list_config",
    method: "GET",
    path: "/config",
    summary: "List the key names in the owner's central config (agent.env). Tokens are left out.",
    response: { keys: { type: "array", items: { type: "string" } } },
    run: () => toolsConfig(),
    mcp: {
      description: "List the key names in the owner's central config (agent.env). Read values with get_config.",
      result: (body) => body.keys.join("\n") || "(agent.env has no keys you can read)",
    },
  },
  {
    id: "get_config",
    method: "GET",
    path: "/config/{key}",
    summary: "Read one value from agent.env. 404 if the key doesn't exist, 403 for tokens.",
    input: { key: { type: "string", description: "Key name, e.g. EXAMPLE_API_URL" } },
    required: ["key"],
    response: { key: { type: "string" }, value: { type: "string" } },
    run: ({ key }) => toolsConfig(key),
    mcp: {
      description: "Read one value from the owner's central config (agent.env). If the key doesn't exist, tell the owner which key to add instead of guessing a value.",
      result: (body) => body.value,
    },
  },
];

for (const route of API) {
  route.params = [...route.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
  route.pattern = new RegExp(`^${route.path.replace(/\{\w+\}/g, "([^/]+)")}/?$`);
  // Paths without a version prefix are v1; a breaking change gets a new /v2/... entry.
  route.version = Number(route.path.match(/^\/v(\d+)\//)?.[1] ?? 1);
}

// Shared by REST and MCP, so both get the same input checks and usage records.
// ctx: { via: "rest" | "mcp", caller } from identifyCaller.
async function callRoute(route, input, ctx) {
  const result = await validateAndRun(route, input);
  if (ctx) recordUsage(route, ctx.via, ctx.caller, result[0]);
  return result;
}

async function validateAndRun(route, input) {
  for (const name of route.required ?? []) {
    if (typeof input[name] !== "string" || !input[name].trim()) {
      return [400, { ok: false, error: `${name} is required` }];
    }
  }
  for (const [name, schema] of Object.entries(route.input ?? {})) {
    if (input[name] !== undefined && schema.type === "string" && typeof input[name] !== "string") {
      return [400, { ok: false, error: `${name} must be a string` }];
    }
    if (input[name] !== undefined && schema.type === "integer") {
      // Query parameters arrive as strings; JSON bodies and MCP arguments as numbers.
      const n = Number(input[name]);
      if (input[name] === "" || !Number.isInteger(n)) return [400, { ok: false, error: `${name} must be a whole number` }];
      input[name] = n;
    }
    if (input[name] !== undefined && schema.enum && !schema.enum.includes(input[name])) {
      return [400, { ok: false, error: `${name} must be one of: ${schema.enum.join(", ")}` }];
    }
  }
  return route.run(input);
}

function apiIndex() {
  return {
    ok: true,
    openapi: "/openapi.json",
    mcp: "/mcp",
    endpoints: API.map((r) => ({
      method: r.method, path: r.path, summary: r.summary, version: r.version, mcpTool: r.mcp ? r.id : null,
      ...(r.deprecated && { deprecated: r.deprecated }),
    })),
  };
}

function openApiSpec() {
  const json = (schema) => ({ "application/json": { schema } });
  const error = { type: "object", properties: { ok: { const: false }, error: { type: "string" } } };
  const paths = {};
  for (const r of API) {
    // Inputs that aren't path parameters go in the JSON body for POST, and in the query string otherwise.
    const otherFields = Object.keys(r.input ?? {}).filter((k) => !r.params.includes(k));
    const bodyFields = r.method === "POST" ? otherFields : [];
    const queryFields = r.method === "POST" ? [] : otherFields;
    const parameters = [
      ...r.params.map((name) => ({ name, in: "path", required: true, schema: r.input[name] })),
      ...queryFields.map((name) => ({ name, in: "query", required: (r.required ?? []).includes(name), schema: r.input[name] })),
    ];
    const op = {
      operationId: r.id,
      summary: r.summary,
      "x-version": r.version,
      ...(r.deprecated && { deprecated: true, description: `Deprecated: ${r.deprecated}.` }),
      ...(r.mcp && { "x-mcp-tool": r.id }),
      ...(parameters.length && { parameters }),
      ...(bodyFields.length && {
        requestBody: {
          required: true,
          content: json({
            type: "object",
            properties: Object.fromEntries(bodyFields.map((k) => [k, r.input[k]])),
            required: (r.required ?? []).filter((k) => bodyFields.includes(k)),
          }),
        },
      }),
      responses: {
        200: { description: "Success", content: json({ type: "object", properties: { ok: { const: true }, ...r.response } }) },
        default: { description: "Error", content: json(error) },
      },
    };
    (paths[r.path] ??= {})[r.method.toLowerCase()] = op;
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "agent-tools",
      version: "1.0.0",
      description: "Tools service of the agent container. Every endpoint marked x-mcp-tool is also an MCP tool at /mcp.",
    },
    servers: [{ url: `http://127.0.0.1:${cfg.toolsPort}` }],
    paths,
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on("data", (chunk) => {
      bytes += chunk.length;
      // Room for an HTML email body
      if (bytes > 2 * 1024 * 1024) {
        req.removeAllListeners("data");
        return reject(Object.assign(new Error("Body too large"), { status: 413 }));
      }
      chunks.push(chunk);
    });
    // Decode once, so a character split across two chunks stays intact
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// ---------- MCP ----------
// The API's mcp entries as an MCP server (streamable HTTP, stateless JSON responses) at
// /mcp. Registered at user scope, so every Claude session in the container gets it.

const MCP_NAME = "agent-tools";

const MCP_INSTRUCTIONS = `Tools provided by the container this session runs in, on the owner's own machine.
- notify: send the owner a Telegram message. Use it when the owner asked to be told about something (a result, a finished long task, a failure in something they rely on). Don't use it for progress updates or debugging, and don't send the same message twice.
- email: send an email, for longer content the owner wants by mail (reports, digests, summaries). Use notify for short alerts. It goes to the owner by default; only send to other people when the owner asked for it.
- get_config / list_config: read values from the owner's central config (agent.env). Use these for URLs, account names and other settings instead of asking the owner or hardcoding values. If a needed key is missing, tell the owner the exact key name to add; never invent a value. Bot and GitHub tokens are never returned.
- add_schedule / list_schedules / run_schedule / remove_schedule: run a command regularly, such as a project's daily script. Use these instead of crontab, systemd or a sleep loop. After adding a job, test it with run_schedule and check get_log. By default the owner gets a Telegram message only when a run fails.
- list_logs / get_log: read the container's logs, 'agent' and one per scheduled job, to troubleshoot.
- list_worklogs: unfinished work recorded in projects' work logs (/workspace/<project>/.agent/worklog.md, see "Work log" in your instructions). Keep a work log while work is unfinished, and use it to resume after a lost session.
- get_version: which build of the container is running (commit, branch, build time). Use it whenever the owner asks for the version.
- issue_flow_status / enable_issue_flow / disable_issue_flow / check_issue_flow: the issue flow, which takes a workspace app's GitHub issues through specs, approval and a pull request automatically (playbook: /opt/agent/sdd-flow.md). Turn it on when the owner asks; each app's runs log to sdd-<app>.
Every tool is also a REST endpoint at $AGENT_TOOLS_URL, described by $AGENT_TOOLS_URL/openapi.json. Programs you write in /workspace can't use MCP, so they must call those endpoints instead.`;

const mcpTools = () =>
  API.filter((r) => r.mcp).map((r) => ({
    name: r.id,
    description: r.deprecated ? `Deprecated: ${r.deprecated}. ${r.mcp.description}` : r.mcp.description,
    inputSchema: { type: "object", properties: r.input ?? {}, required: r.required ?? [] },
  }));

async function mcpCallTool(name, args, ctx) {
  const route = API.find((r) => r.mcp && r.id === name);
  if (!route) return null;
  const [, body] = await callRoute(route, args && typeof args === "object" ? args : {}, ctx);
  return { content: [{ type: "text", text: body.ok ? route.mcp.result(body) : body.error }], isError: !body.ok };
}

async function handleMcp(raw, caller) {
  const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
  let msg;
  try { msg = JSON.parse(raw); } catch { return [400, rpcError(null, -32700, "Parse error")]; }
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return [400, rpcError(null, -32600, "Invalid request")];

  const { id, method, params } = msg;
  if (id === undefined || id === null) return [202, null]; // a notification, e.g. notifications/initialized
  const result = (value) => [200, { jsonrpc: "2.0", id, result: value }];

  switch (method) {
    case "initialize":
      return result({
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: MCP_NAME, version: "1.0.0" },
        // Built per session, so a new session learns about work a lost one left unfinished.
        instructions: MCP_INSTRUCTIONS + sessionNote(listWorklogs(WORKSPACE)),
      });
    case "ping":
      return result({});
    case "tools/list":
      return result({ tools: mcpTools() });
    case "tools/call": {
      const called = await mcpCallTool(params?.name, params?.arguments, { via: "mcp", caller: caller() });
      return called ? result(called) : [200, rpcError(id, -32602, `Unknown tool: ${params?.name}`)];
    }
    default:
      return [200, rpcError(id, -32601, `Method not found: ${method}`)];
  }
}

// Add (or fix) the user-scope MCP entry so every Claude session in the container connects.
async function registerMcpServer() {
  const want = { type: "http", url: `http://127.0.0.1:${cfg.toolsPort}/mcp` };
  const have = readClaudeJson().mcpServers?.[MCP_NAME];
  if (have?.type === want.type && have?.url === want.url) return;
  try {
    if (have) await execFileAsync("claude", ["mcp", "remove", "--scope", "user", MCP_NAME], { timeout: 30_000 });
    await execFileAsync("claude", ["mcp", "add-json", "--scope", "user", MCP_NAME, JSON.stringify(want)], { timeout: 30_000 });
    log(`Registered the ${MCP_NAME} MCP server for Claude sessions.`);
  } catch (e) {
    log(`Could not register the ${MCP_NAME} MCP server: ${(e.stderr || e.message).trim()}`);
  }
}

// ---------- HTTP server ----------

async function handleTools(req) {
  const { pathname, searchParams } = new URL(req.url, "http://localhost");
  let who;
  const caller = () => (who ??= identifyCaller(req));

  if (pathname === "/mcp") {
    return req.method === "POST"
      ? handleMcp(await readBody(req), caller)
      : [405, { ok: false, error: "MCP clients POST JSON-RPC to /mcp" }];
  }
  if (req.method === "GET" && pathname === "/") return [200, apiIndex()];
  if (req.method === "GET" && pathname === "/openapi.json") return [200, openApiSpec()];

  for (const route of API) {
    const m = route.method === req.method && pathname.match(route.pattern);
    if (!m) continue;
    let input = {};
    if (req.method === "POST") {
      const raw = await readBody(req);
      try { input = raw ? JSON.parse(raw) : {}; } catch { input = null; }
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        return [400, { ok: false, error: "The body must be a JSON object" }];
      }
    } else {
      for (const name of Object.keys(route.input ?? {})) {
        if (searchParams.has(name)) input[name] = searchParams.get(name);
      }
    }
    route.params.forEach((name, i) => { input[name] = decodeURIComponent(m[i + 1]); });
    return callRoute(route, input, { via: "rest", caller: caller() });
  }
  return [404, { ok: false, error: "Unknown endpoint. GET / lists the endpoints, GET /openapi.json describes them." }];
}

function startToolsServer() {
  const server = createServer(async (req, res) => {
    let status, body;
    try {
      [status, body] = await handleTools(req);
    } catch (e) {
      [status, body] = [e.status || 500, { ok: false, error: e.message }];
    }
    if (body === null) return res.writeHead(status).end();
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  server.on("error", (e) => log(`Tools API failed: ${e.message}`));
  server.listen(cfg.toolsPort, "127.0.0.1", () => log(`Tools API on http://127.0.0.1:${cfg.toolsPort}`));
}

// ---------- main ----------

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    stopping = true;
    saveUsage();
    issueFlow.stop();
    try { supercronic?.kill("SIGTERM"); } catch {}
    try { tmux("kill-server"); } catch {}
    process.exit(0);
  });
}

{
  const v = versionInfo();
  log(`Container version ${v.shortCommit ?? "unknown"}${v.ref ? ` (${v.ref})` : ""}${v.builtAt ? `, built ${v.builtAt}` : ""}`);
}
startToolsServer();
clearStaleJobStates();
startScheduler();
issueFlow.start();
await registerMcpServer();
if (telegram) pollTelegram();
else log("Telegram is not configured (TELEGRAM_TOKEN / ALLOWED_USER_IDS in agent.env); messages go to the container log only.");

setInterval(() => watchdog().catch((e) => log(`Watchdog failed: ${e.message}`)), cfg.checkMs);

for (;;) {
  await waitFor(() => !state.loginActive, Infinity);
  if (!(await loggedIn())) {
    const ok = await loginFlow("Claude needs a login.", false);
    if (!ok) {
      // Wait for /login, or a login made another way (docker exec).
      await waitFor(async () => {
        if (state.loginRequested) {
          state.loginRequested = false;
          return true;
        }
        return loggedIn();
      }, Infinity, 10_000);
      continue;
    }
  }
  await ensureWorkspaceTrusted();
  await runRemoteControl();
  if (!state.rcRestart) await waitFor(() => state.rcRestart, 60_000);
  state.rcRestart = false;
}
