import {
  loginUser,
  logoutUser,
  onAuthChange,
  saveScreenshot,
  createSession,
  endSession,
  getTodaySessionsSummary,
  updateUserStatus,
  TRACKER_SETTINGS_DEFAULTS,
  watchTrackerSettings,
  getManualTimeForDay,
  addManualTime,
  deleteManualTime,
  saveSessionSegments,
  saveSessionHeartbeat,
  saveSessionTask,
  watchRemovedTimeForDay,
} from "./firebase.js";
import { uploadScreenshot } from "./screenshotStorage.js";
import { applyManualOverride, mergeWindows } from "./manualOverride.js";
import { createTicketPicker } from "./ticketPicker.js";
import { clock, daysFromWeek, hm, t12, targets } from "./targets.js";
import { IS_DEV_BUILD } from "./config.js";
import {
  dayKey,
  isNote,
  noteTask,
  pickTicketFields,
  rememberNote,
  STALE_MS,
  taskSnapshot,
  ticketChanged,
} from "./tickets.js";

let currentUser = null;
let currentSessionId = null;
let sessionStartTime = null;
let sessionStartedAtMs = null;
let elapsedBeforePauseMs = 0;
let totalIdleMs = 0;
let timerInterval = null;
let screenshotTimeout = null;
let midnightTimeout = null;
let newSessionTimeout = null;
let sessionPersistInterval = null;
let isIdle = false;
let idlePollInterval = null;
let isSessionPaused = false;
let pausedDueToIdle = false;
let idleResumeInProgress = false;
let todayEndedSeconds = 0;
let todayIdleSeconds = 0;
// Today's tracker sessions as { id, start, end, activeMs, idleMs, segments }.
let todaySessions = [];
// Today's manual time entries: [{ id, start: Date, end: Date, minutes, note }].
let manualEntries = [];

// The Linear ticket being worked on ("Working on" menu), or a note when there
// is no ticket (type "note", see noteTask). One of the two is needed to Start.
// { uid, id, identifier, title, url, status, project, group, pickedDay };
// kept in the store until logout, and dropped the next day once no session
// is running. ticketList is the last list loaded from the portal.
let selectedTicket = null;
// "No ticket? Write a note": the note box is shown instead of the ticket
// field. noteDraft is what's typed. A note becomes the task only when the
// person confirms it: "Add note" (or Enter), "Save" after "Edit", or picking
// it from "Today's notes" in the menu. Typing alone never changes the task.
let noteMode = false;
let noteDraft = "";
let noteEditing = false; // "Edit" was clicked on the current note
let noteAdding = false; // "New note" was clicked while a note is the task
// Today's notes on this computer ({ uid, day, notes }, see rememberNote).
let todayNotes = { uid: null, day: null, notes: [] };
let ticketList = { uid: null, tickets: [], fetchedAtMs: null };
let ticketsLoading = false;
let ticketsError = null;
let deviceId = null;
let appVersion = null;
// The ticket the running session last recorded (sessions/{id}.taskId).
let sessionTaskId = null;

// Active/idle blocks of the current session, so manual time can replace the
// exact minutes it covers: [{ k: "a" | "i", s, e, t }] in ms. `t` is the
// Linear ticket (issue id) the block was worked on; picking another ticket
// starts a new block. Paused time has no block. Saved with the session
// (sessions/{id}.segments).
let segmentLog = [];
let openSegment = null;

const currentTaskId = () => selectedTicket?.id || null;

function closeSegment(endMs) {
  if (!openSegment) return;
  const e = Math.max(openSegment.s, Math.round(endMs));
  if (e > openSegment.s) {
    segmentLog.push({
      k: openSegment.k,
      s: openSegment.s,
      e,
      ...(openSegment.t ? { t: openSegment.t } : {}),
    });
  }
  openSegment = null;
}

function openSegmentAt(kind, startMs) {
  let s = Math.round(startMs);
  if (openSegment) {
    // A backdated start (e.g. idle since the last input) never reaches before
    // the block it ends.
    s = Math.max(s, openSegment.s);
    closeSegment(s);
  }
  const t = currentTaskId();
  openSegment = t ? { k: kind, s, t } : { k: kind, s };
}

function beginSegments(startMs) {
  segmentLog = [];
  openSegment = null;
  openSegmentAt("a", startMs);
}

function currentSegments(nowMs = Date.now()) {
  return openSegment
    ? [...segmentLog, { ...openSegment, e: Math.max(openSegment.s, nowMs) }]
    : [...segmentLog];
}

function syncSegments() {
  if (currentSessionId) void saveSessionSegments(currentSessionId, currentSegments());
}

// Heartbeat every 2 minutes while a session is open: running, idle or paused.
// When the PC shuts down, the battery dies or the app is killed, the beats
// stop and the portal shows the session as ended at the last one (after 10
// minutes of silence) instead of running until the app starts again.
const HEARTBEAT_MS = 2 * 60 * 1000;
function sendHeartbeat() {
  if (currentSessionId) void saveSessionHeartbeat(currentSessionId, currentSegments());
}
setInterval(sendHeartbeat, HEARTBEAT_MS);
let idleStartedAtMs = null;
let isAppClosingHandled = false;
let autoRestartInProgress = false;

// Set by admins in the portal (trackerSettings/{uid}); defaults until loaded.
let trackerSettings = { ...TRACKER_SETTINGS_DEFAULTS };
let stopSettingsWatch = null;
const getIdleThresholdMs = () => trackerSettings.idleThresholdMin * 60 * 1000;
const getScreenshotBlockMs = () =>
  trackerSettings.screenshotIntervalMin * 60 * 1000;
// getIdleTime() has whole-second resolution and the Windows probe takes a
// moment, so "last input" can look a few seconds later than it really was.
const IDLE_INPUT_TOLERANCE_MS = 5 * 1000;
const POWER_IDLE_EVENTS = new Set(["suspend", "lock-screen", "display-sleep"]);
const POWER_ACTIVE_EVENTS = new Set(["resume", "unlock-screen", "display-on"]);

const loginView = document.getElementById("login-view");
const dashView = document.getElementById("dashboard-view");
const emailInput = document.getElementById("email");
const passInput = document.getElementById("password");
const loginBtn = document.getElementById("login-btn");
const loginError = document.getElementById("login-error");
const welcomeMsg = document.getElementById("welcome-msg");
const timerDisplay = document.getElementById("timer-display");
const startBtn = document.getElementById("start-btn");
const stopBtn = document.getElementById("stop-btn");
const endBtn = document.getElementById("end-btn");
const statusText = document.getElementById("status-text");
const todayTotalTime = document.getElementById("today-total-time");
const todayIdleTime = null; // the design shows tracked and manual time only
const toastArea = document.getElementById("toast-area");
const logoutBtn = document.getElementById("logout-btn");
const rememberCheckbox = document.getElementById("remember-me");
const openLogBtn = document.getElementById("open-log-btn");
const $ = (id) => document.getElementById(id);
// The Dev build says so, so it's never mistaken for the real tracker.
if (IS_DEV_BUILD) {
  document.title = "Activity Tracker Dev";
  for (const id of ["dev-badge", "dev-badge-login"]) $(id).hidden = false;
}
const picker = createTicketPicker({
  // A row of "Today's notes" goes back to that note.
  onPick: (ticket) => void (isNote(ticket) ? pickNote(ticket.title) : pickTicket(ticket)),
  onReload: () => void loadTickets({ force: true }),
  onOpen: () => void loadTickets(),
  onNoteMode: (on) => setNoteMode(on),
  onNoteInput: (text) => {
    noteDraft = text;
    renderTicketPicker();
  },
  onNoteSubmit: (text) => void pickNote(text),
  onNoteEdit: () => {
    if (!isNote(selectedTicket)) return;
    noteEditing = true;
    noteDraft = selectedTicket.title;
    renderTicketPicker();
    picker.focusNote?.();
  },
  // "New note": an empty box for another note; the current one stays the
  // task until the new one is added.
  onNoteNew: () => openNewNote(),
  onNoteCancel: () => {
    noteEditing = false;
    noteAdding = false;
    noteDraft = "";
    renderTicketPicker();
  },
});
let updateIsReadyToInstall = false;
let permissionCheckInProgress = false;

// ─── Banner: one line under the header (design: offline, update, permission;
// plus the last error). It takes the coaching line's place while shown. The
// most urgent one shows: permission, offline, update, error.
const BANNER_ICON = {
  offline: "M3 3l14 14M6.5 9.5A6 6 0 0 1 14 9M3 7a10 10 0 0 1 4-2.4M17 7a10 10 0 0 0-3.6-2.2M8.5 12.5a2.5 2.5 0 0 1 3 0M10 15.5h.01",
  update: "M10 3v9M6 8l4 4 4-4M4 16h12",
  warn: "M10 6v5M10 14h.01M8.6 3.2L2.4 14a1.6 1.6 0 0 0 1.4 2.4h12.4a1.6 1.6 0 0 0 1.4-2.4L11.4 3.2a1.6 1.6 0 0 0-2.8 0z",
};
const BANNER_LOOK = {
  grey: { color: "#d4d4d8", bg: "#18181b", border: "rgba(255,255,255,0.12)" },
  blue: { color: "#93c5fd", bg: "rgba(59,130,246,0.08)", border: "rgba(59,130,246,0.3)" },
  amber: { color: "#fbbf24", bg: "rgba(245,158,11,0.08)", border: "rgba(245,158,11,0.3)" },
  red: { color: "#f87171", bg: "rgba(239,68,68,0.08)", border: "rgba(239,68,68,0.3)" },
};
const banners = { permission: null, offline: null, update: null, error: null };
function setBanner(kind, value) {
  banners[kind] = value;
  renderBanner();
}
function renderBanner() {
  const el = $("banner");
  const b = banners.permission || banners.offline || banners.update || banners.error;
  el.hidden = !b;
  renderSync();
  renderTargets();
  if (!b) return;
  const look = BANNER_LOOK[b.look];
  el.style.background = look.bg;
  el.style.border = `1px solid ${look.border}`;
  el.title = b.long || "";
  $("banner-svg").setAttribute("stroke", look.color);
  $("banner-icon").setAttribute("d", BANNER_ICON[b.icon]);
  $("banner-title").textContent = b.title;
  $("banner-title").style.color = look.color;
  if (b.text) $("banner-text").replaceChildren(" · ", b.text);
  else $("banner-text").replaceChildren();
  const action = $("banner-action");
  action.hidden = !b.action;
  action.textContent = b.action || "";
  action.style.color = look.color;
  action.style.border = `1px solid ${look.border}`;
  action.disabled = false;
  action.onclick = b.onAction || null;
}

// Header: Synced / Offline / Not saving.
function renderSync() {
  const [text, color, title] = banners.permission
    ? ["Not saving", "#fbbf24", "Screen recording is off"]
    : banners.offline
      ? ["Offline", "#a1a1aa", "Saved on this computer"]
      : ["Synced", "#34d399", "Everything is saved to the portal"];
  $("sync-text").textContent = text;
  $("sync-dot").style.background = color;
  $("sync-pill").style.color = color;
  $("sync-pill").title = title;
}
const onlineChanged = () =>
  setBanner(
    "offline",
    navigator.onLine
      ? null
      : {
          look: "grey",
          icon: "offline",
          title: "Offline",
          text: "saved here, syncs later",
          long: "Your time is saved on this computer and syncs to the portal when you're back online.",
        },
  );
window.addEventListener("online", onlineChanged);
window.addEventListener("offline", onlineChanged);

function showPermissionBanner({ title, text, long, actionText = "Fix it", onAction }) {
  setBanner("permission", {
    look: "amber",
    icon: "warn",
    title,
    text,
    long,
    action: actionText,
    onAction: async () => {
      if (onAction) await onAction();
    },
  });
}

function hidePermissionBanner() {
  setBanner("permission", null);
}

// Only once the update is downloaded: "Update 1.0.12 · session keeps running".
function showUpdateBanner({ version }) {
  updateIsReadyToInstall = true;
  setBanner("update", {
    look: "blue",
    icon: "update",
    title: `Update${version ? ` ${version}` : ""}`,
    text: "session keeps running",
    long: `Version ${version || "(new)"} is ready. Restarting takes a few seconds; your session keeps running and nothing is lost.`,
    action: "Restart",
    onAction: () => void restartForUpdate(),
  });
}

function hideUpdateBanner() {
  updateIsReadyToInstall = false;
  setBanner("update", null);
}

async function restartForUpdate() {
  if (!updateIsReadyToInstall) return;
  const action = $("banner-action");
  action.disabled = true;
  action.textContent = "Restarting…";
  try {
    const result = await window.tracker.quitAndInstall();
    if (!result) throw new Error("quitAndInstall failed");
  } catch (err) {
    console.error("Update restart failed:", err);
    showToast("Could not restart for update. Please close the app manually.");
    renderBanner();
  }
}

// The last error (not in the design): the same banner, with the log file.
function showDiagnostic(message, at = new Date().toISOString()) {
  if (!message) return;
  const time = new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });
  setBanner("error", {
    look: "red",
    icon: "warn",
    title: "Something went wrong",
    text: message,
    long: `${message} (${time})`,
    action: "Open log",
    onAction: () => void window.tracker.openLogFile?.(),
  });
}

function hideDiagnostic() {
  setBanner("error", null);
}

function friendlyScreenshotError(err) {
  const msg = (err?.message || String(err || "")).trim();
  if (/permission|not allowed|screen recording|no screen sources/i.test(msg)) {
    return "Screen Recording permission issue — see the banner above.";
  }
  if (/upload/i.test(msg)) {
    return `Upload failed: ${msg}`;
  }
  if (/network|fetch|ENOTFOUND|ETIMEDOUT|ECONN/i.test(msg)) {
    return "Network error while uploading the screenshot.";
  }
  return msg || "Unknown screenshot error.";
}

if (openLogBtn) {
  openLogBtn.addEventListener("click", async () => {
    try {
      await window.tracker.openLogFile();
    } catch (err) {
      console.error("Failed to open log file:", err);
    }
  });
}

if (window.tracker.onDiagnostic) {
  window.tracker.onDiagnostic((payload) => {
    if (!payload?.message) return;
    showDiagnostic(
      friendlyScreenshotError({ message: payload.message }),
      payload.at,
    );
  });
}

function resetStuckButtons() {
  try {
    if (!currentSessionId && startBtn && startBtn.disabled) {
      resetStartButton();
    }
  } catch (_) {}
}

// ─── Working on: the Linear ticket, or a note ───────────────────────────────
// Start needs a ticket, or an added note in note mode; without one the button
// opens the menu (or goes to the note box).
const canStartWith = () => (noteMode ? isNote(selectedTicket) : !!selectedTicket);

function resetStartButton() {
  startBtn.disabled = false;
  setStartText(
    canStartWith()
      ? "Start"
      : noteMode
        ? "Add a note to start"
        : "Choose a ticket to start",
  );
}
function setStartText(text) {
  $("start-btn-text").textContent = text;
}

// Today's notes for the menu (newest first), as pickable rows.
function notesForMenu() {
  if (!currentUser || todayNotes.uid !== currentUser.uid || todayNotes.day !== dayKey(Date.now())) {
    return [];
  }
  return todayNotes.notes
    .map((n) => noteTask(n.title, currentUser.uid, Date.now()))
    .filter(Boolean);
}

function renderTicketPicker() {
  picker.update({
    tickets: ticketList.tickets,
    selected: selectedTicket,
    fetchedAtMs: ticketList.fetchedAtMs,
    loading: ticketsLoading,
    error: ticketsError,
    required: !canStartWith() && !currentSessionId,
    noteMode,
    noteText: noteDraft,
    noteEditing,
    noteAdding,
    notes: notesForMenu(),
  });
}

// The header link: "No ticket? Write a note" / "Pick a ticket instead".
// Switching back to tickets keeps a note that is already the task until a
// ticket is picked.
function setNoteMode(on) {
  noteMode = !!on;
  noteEditing = false;
  noteAdding = false;
  noteDraft = "";
  renderTicketPicker();
  if (!currentSessionId && !startBtn.disabled) resetStartButton();
  // A note that is already the task shows as a locked field; else the box.
  if (noteMode && !isNote(selectedTicket)) picker.focusNote?.();
}

function openNewNote() {
  noteMode = true;
  noteEditing = false;
  noteAdding = isNote(selectedTicket); // else the empty box shows anyway
  noteDraft = "";
  renderTicketPicker();
  if (!currentSessionId && !startBtn.disabled) resetStartButton();
  picker.focusNote?.();
}

// Makes a confirmed note the task ("Add note", "Save", or a row of today's
// notes). Blank or too long: nothing happens. The same text as the current
// note: nothing is written. Running: the open block ends and a new one starts
// on the note, one write, like a ticket switch.
async function pickNote(text) {
  if (!currentUser) return false;
  const note = noteTask(text, currentUser.uid, Date.now());
  if (!note) {
    renderTicketPicker();
    return false;
  }
  noteMode = true;
  noteEditing = false;
  noteAdding = false;
  noteDraft = "";
  todayNotes = rememberNote(todayNotes, note, currentUser.uid, note.pickedDay);
  void window.tracker.storeSet("todayNotes", todayNotes);
  if (
    selectedTicket?.id === note.id &&
    selectedTicket.title === note.title &&
    selectedTicket.pickedDay === note.pickedDay
  ) {
    renderTicketPicker();
    if (!currentSessionId && !startBtn.disabled) resetStartButton();
    return true;
  }
  selectedTicket = note;
  await saveSelectedTicket();
  renderTicketPicker();
  if (!currentSessionId) {
    if (!startBtn.disabled) resetStartButton();
    return true;
  }
  await syncSessionTask();
  return true;
}

function saveSelectedTicket() {
  return window.tracker.storeSet("selectedTicket", selectedTicket);
}

// What a new session records: this computer, the tracker version, and the
// ticket it starts on. A session today keeps today's pick.
function sessionMeta() {
  if (selectedTicket) {
    selectedTicket.pickedDay = dayKey(Date.now());
    void saveSelectedTicket();
  }
  sessionTaskId = selectedTicket?.id || null;
  return {
    deviceId,
    appVersion,
    task: selectedTicket
      ? { id: selectedTicket.id, snapshot: taskSnapshot(selectedTicket, Date.now()) }
      : null,
  };
}

async function pickTicket(ticket) {
  if (!currentUser) return;
  const next = {
    uid: currentUser.uid,
    ...pickTicketFields(ticket),
    pickedDay: dayKey(Date.now()),
  };
  selectedTicket = next;
  noteMode = false; // a ticket ends note mode
  noteEditing = false;
  noteAdding = false;
  await saveSelectedTicket();
  renderTicketPicker();
  if (!currentSessionId) {
    // While a session is being created, setActiveUI syncs the pick after.
    if (!startBtn.disabled) resetStartButton();
    return;
  }
  await syncSessionTask();
}

// Makes the running session follow the picked ticket. Running or idle: the
// open block ends now and a new one starts on the ticket. Paused: there is
// no open block; Resume starts one on it. One write, only on a change.
async function syncSessionTask({ force = false } = {}) {
  if (!currentSessionId || !selectedTicket) return;
  if (!force && sessionTaskId === selectedTicket.id) return;
  sessionTaskId = selectedTicket.id;
  if (openSegment && openSegment.t !== selectedTicket.id) {
    openSegmentAt(openSegment.k, Date.now());
  }
  void persistSessionState();
  try {
    await saveSessionTask(
      currentSessionId,
      selectedTicket.id,
      taskSnapshot(selectedTicket, Date.now()),
      currentSegments(),
    );
  } catch (err) {
    console.error("Failed to save the ticket on the session:", err);
  }
}

// The open tickets from Linear, through the portal. Only reloads when asked
// (reload icon), at sign-in, or when the menu opens on an old list.
async function loadTickets({ force = false } = {}) {
  const user = currentUser;
  if (!user || ticketsLoading) return;
  // Opening the menu reloads only an old list; after a failed load the menu
  // shows why, and "Try again" or the reload icon retries.
  const lastTry = ticketsError?.atMs || ticketList.fetchedAtMs;
  if (!force && lastTry && Date.now() - lastTry < STALE_MS) return;

  ticketsLoading = true;
  renderTicketPicker();
  let res;
  try {
    const token =
      typeof user.getIdToken === "function" ? await user.getIdToken() : "";
    res = await window.tracker.getLinearTickets(token);
  } catch (err) {
    res = { ok: false, code: "offline", message: err?.message || "" };
  }
  ticketsLoading = false;
  if (currentUser?.uid !== user.uid) return; // signed out meanwhile

  if (res?.ok) {
    ticketList = {
      uid: user.uid,
      tickets: (res.tickets || []).map(pickTicketFields),
      fetchedAtMs: Date.now(),
    };
    ticketsError = null;
    void window.tracker.storeSet("linearTickets", ticketList);
    await followSelectedTicket();
  } else {
    ticketsError = {
      code: res?.code || "error",
      message: res?.message || "",
      atMs: Date.now(),
    };
    void window.tracker.logEvent?.(
      "linear",
      `tickets not loaded: ${ticketsError.code} ${ticketsError.message}`,
    );
  }
  renderTicketPicker();
}

// A reload shows the picked ticket's newest title and status: the running
// session's snapshot follows, so the portal shows the status it had that day.
async function followSelectedTicket() {
  if (!selectedTicket || isNote(selectedTicket)) return;
  const latest = ticketList.tickets.find((t) => t.id === selectedTicket.id);
  if (!latest || !ticketChanged(selectedTicket, latest)) return;
  selectedTicket = { ...selectedTicket, ...latest };
  await saveSelectedTicket();
  await syncSessionTask({ force: true });
}

// At sign-in: this computer's id, the version, the saved list and the pick.
// Yesterday's pick is dropped unless its session is still being restored.
async function restoreTicketState(uid) {
  deviceId = await window.tracker.storeGet("deviceId");
  if (!deviceId) {
    deviceId = crypto.randomUUID();
    await window.tracker.storeSet("deviceId", deviceId);
  }
  try {
    appVersion = (await window.tracker.getAppVersion?.()) || null;
  } catch (_) {
    appVersion = null;
  }
  const cached = await window.tracker.storeGet("linearTickets");
  ticketList =
    cached?.uid === uid && Array.isArray(cached.tickets)
      ? cached
      : { uid, tickets: [], fetchedAtMs: null };
  ticketsError = null;
  const saved = await window.tracker.storeGet("selectedTicket");
  const hasSession =
    (await window.tracker.storeGet("sessionUserId")) === uid &&
    !!(await window.tracker.storeGet("sessionId"));
  selectedTicket =
    saved?.uid === uid &&
    saved?.id &&
    (hasSession || saved.pickedDay === dayKey(Date.now()))
      ? saved
      : null;
  noteMode = isNote(selectedTicket);
  noteDraft = "";
  noteEditing = false;
  noteAdding = false;
  const notes = await window.tracker.storeGet("todayNotes");
  todayNotes =
    notes?.uid === uid && notes?.day === dayKey(Date.now()) && Array.isArray(notes.notes)
      ? notes
      : { uid, day: dayKey(Date.now()), notes: [] };
  renderTicketPicker();
}

function forgetTickets() {
  selectedTicket = null;
  noteMode = false;
  noteDraft = "";
  noteEditing = false;
  noteAdding = false;
  todayNotes = { uid: null, day: null, notes: [] };
  ticketList = { uid: null, tickets: [], fetchedAtMs: null };
  ticketsError = null;
  ticketsLoading = false;
  picker.close();
  renderTicketPicker();
}

// ─── Tracker events ─────────────────────────────────────────────────────────
// After a change is saved to Firebase, the tracker tells the portal
// (timer.started, manual_time.created, manual_time.deleted), which posts it to
// the person's Discord channel. Sent in the background with one retry; a
// failure is only logged and never affects tracking.
const EVENT_RETRY_MS = 30 * 1000;

async function sendEventOnce(user, event) {
  try {
    const token =
      typeof user.getIdToken === "function" ? await user.getIdToken() : "";
    return await window.tracker.sendTrackerEvent(token, event);
  } catch (err) {
    return { ok: false, code: "offline", message: err?.message || "" };
  }
}

function sendTrackerEvent(event, onSent) {
  const user = currentUser;
  if (!user || typeof window.tracker.sendTrackerEvent !== "function") return;
  void (async () => {
    let res = await sendEventOnce(user, event);
    if (!res?.ok && res?.status !== 400) {
      await new Promise((r) => setTimeout(r, EVENT_RETRY_MS));
      if (currentUser?.uid !== user.uid) return; // signed out meanwhile
      res = await sendEventOnce(user, event);
    }
    if (res?.ok) onSent?.(res);
    else {
      void window.tracker.logEvent?.(
        "tracker-event",
        `${event.type} not sent: ${res?.status || ""} ${res?.code || ""} ${res?.message || ""}`,
      );
    }
  })();
}

// Start button: "has started work" is posted for the first start of the
// Pakistan-time day only. The day is remembered once the portal has it, so a
// failed send is tried again on the next Start that day.
// The app also starts a session by itself when it reopens after the PC went
// off with the timer running. That counts as starting work too, but only the
// first start of the day is sent (onlyFirst), so an ordinary restart later in
// the day stays quiet.
async function sendTimerStarted({ onlyFirst = false } = {}) {
  const uid = currentUser?.uid;
  if (!uid) return;
  const day = getPkDateString();
  const last = await window.tracker.storeGet("workStartedDay").catch(() => null);
  const firstOfDay = !(last && last.uid === uid && last.day === day);
  if (onlyFirst && !firstOfDay) return;
  sendTrackerEvent({ type: "timer.started", firstOfDay }, () => {
    if (firstOfDay && currentUser?.uid === uid) {
      void window.tracker.storeSet("workStartedDay", { uid, day });
    }
  });
}

const manualTimeEvent = (type, entry) => ({
  type,
  minutes: Math.max(1, Math.round(entry.minutes)),
  note: entry.note || "",
  date: getPkDateString(entry.start),
});

window.addEventListener("unhandledrejection", (event) => {
  const msg = event?.reason?.message || String(event?.reason || "unknown");
  console.error("Unhandled rejection:", event?.reason);
  void window.tracker.logEvent?.("unhandledrejection", msg);
  try {
    showDiagnostic(`Unexpected error: ${msg}`);
  } catch (_) {}
  resetStuckButtons();
});

window.addEventListener("error", (event) => {
  const msg = event?.error?.message || event?.message || "unknown";
  console.error("Uncaught error:", event?.error || event?.message);
  void window.tracker.logEvent?.("uncaught-error", msg);
  resetStuckButtons();
});

function getMissingPermissions(result) {
  const missing = [];
  if (!result?.screenRecording) missing.push("Screen Recording");
  if (!result?.accessibility) missing.push("Accessibility");
  return missing;
}

function withTimeout(promise, ms, fallbackValue) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(fallbackValue), ms)),
  ]);
}

async function checkMacOSPermissions() {
  if (permissionCheckInProgress) return null;
  if (window.tracker.platform !== "darwin") {
    hidePermissionBanner();
    return {
      screenRecording: true,
      accessibility: true,
      idleTime: true,
      missing: [],
    };
  }

  permissionCheckInProgress = true;
  try {
    const result = await withTimeout(
      window.tracker.checkPermissions(),
      12000,
      null,
    );
    if (result === null) {
      console.error("Permission check timed out");
      return { timedOut: true, missing: [] };
    }
    const missing = getMissingPermissions(result);

    if (result?.needsRelaunch) {
      showPermissionBanner({
        title: "Relaunch needed",
        text: "screen recording was just allowed",
        long: "Screen Recording was granted but needs an app relaunch to take effect. Relaunch now so screenshots and activity tracking work.",
        actionText: "Relaunch",
        onAction: async () => {
          await window.tracker.relaunchApp();
        },
      });
    } else if (missing.length > 0) {
      showPermissionBanner({
        // The design's wording when Screen Recording is off.
        title: !result?.screenRecording ? "Screen recording off" : "Accessibility off",
        text: !result?.screenRecording ? "time isn't saved" : "idle time isn't detected",
        long: `Missing: ${missing.join(" and ")}. ${!result?.screenRecording ? "Screenshots can't be taken, so time isn't being saved. " : ""}Turn on ${missing.join(" and ")} for Activity Tracker in System Settings.`,
        actionText: "Fix it",
        onAction: async () => {
          if (!result?.screenRecording) {
            await window.tracker.openPermissionSettings();
          }
          if (!result?.accessibility) {
            await window.tracker.openAccessibilitySettings();
          }
        },
      });
    } else {
      hidePermissionBanner();
    }

    return { ...result, missing };
  } catch (err) {
    console.error("Permission check failed:", err);
    return null;
  } finally {
    permissionCheckInProgress = false;
  }
}

window.tracker.onUpdateStatus((payload) => {
  const status = payload?.status;
  if (!status) return;

  // Downloading happens quietly; the banner shows once it's ready.
  if (status === "available" || status === "downloading") return;

  if (status === "downloaded") {
    showUpdateBanner({ version: typeof payload?.detail === "string" ? payload.detail : "" });
    return;
  }

  if (status === "not-available") {
    hideUpdateBanner();
    return;
  }

  if (status === "error") {
    hideUpdateBanner();
    const reason = typeof payload?.detail === "string" ? payload.detail : "";
    showToast(
      reason
        ? `Update failed: ${reason.split("\n")[0].slice(0, 200)}`
        : "Update failed. Will retry automatically.",
    );
  }
});

window.tracker.onPowerEvent(async (eventName) => {
  if (!currentSessionId) return;

  if (POWER_IDLE_EVENTS.has(eventName)) {
    if (!isIdle && !isSessionPaused) {
      const idleSeconds = Number(await window.tracker.getIdleTime());
      enterIdleMode(Number.isFinite(idleSeconds) ? idleSeconds * 1000 : 0);
    }
    return;
  }

  if (POWER_ACTIVE_EVENTS.has(eventName) && isIdle && !idleResumeInProgress) {
    idleResumeInProgress = true;
    try {
      exitIdleMode();
      showToast("Session active again.");
    } finally {
      idleResumeInProgress = false;
    }
  }
});

window.tracker.onAppClosing(async () => {
  if (isAppClosingHandled) {
    window.tracker.notifyAppClosingDone();
    return;
  }

  isAppClosingHandled = true;
  try {
    if (currentSessionId) {
      await persistSessionState();
      // Check if this is a shutdown - use shutdown timestamp if available
      const pendingEndAtMs = Number(
        await window.tracker.storeGet("pendingSessionEndAtMs"),
      );
      let sessionSaved = false;

      if (Number.isFinite(pendingEndAtMs) && pendingEndAtMs > 0) {
        // System shutdown detected - end session at shutdown time
        sessionSaved = await recoverPendingShutdownSession(pendingEndAtMs);
        if (sessionSaved) {
          console.log(
            "Session ended at system shutdown time:",
            new Date(pendingEndAtMs).toISOString(),
          );
        }
      } else {
        // Normal close - end session at current time
        sessionSaved = await endCurrentSession();
      }
      if (sessionSaved && window.tracker.invoke) {
        await window.tracker.invoke("session-end-confirmed");
        console.log("Session saved and confirmed before quit");
      }
    }
  } catch (err) {
    console.error("Failed to end session on app close:", err);
  } finally {
    window.tracker.notifyAppClosingDone();
  }
});

window.addEventListener("beforeunload", () => {
  if (currentSessionId) {
    void persistSessionState();
  }
});

onAuthChange(async (user) => {
  currentUser = user;
  if (user) {
    startTrackerSettingsWatch(user.uid);
    if (isRecentSignIn(user)) {
      const freshAuthTimeMs = Date.now();
      await window.tracker.storeSet("authTimeMs", freshAuthTimeMs);
      showDashboard(user);
      await restoreTrackerWeek(user.uid);
      void loadTrackerWeek();
      startWeekRefresh();
      await restoreTicketState(user.uid);
      await restoreSession();
      void loadTickets({ force: true });
      await refreshTodayEndedSeconds();
      renderTodayTotalTime();
      await checkMacOSPermissions();
      return;
    }

    const authTimeMs = await ensureAuthTimeMs();
    showDashboard(user);
    await restoreTrackerWeek(user.uid);
    void loadTrackerWeek();
    startWeekRefresh();
    await restoreTicketState(user.uid);
    await restoreSession();
    void loadTickets({ force: true });
    await refreshTodayEndedSeconds();
    renderTodayTotalTime();
    await checkMacOSPermissions();
  } else {
    stopTrackerSettingsWatch();
    clearTimers();
    clearSessionState();
    forgetTickets();
    stopWeekRefresh();
    todayEndedSeconds = 0;
    todaySessions = [];
    renderTodayTotalTime();
    showLogin();
    hidePermissionBanner();
  }
});

// The form's Sign in button and Enter in either field.
$("login-form").addEventListener("submit", (e) => {
  e.preventDefault();
  void handleLogin();
});

async function handleLogin() {
  const email = emailInput.value.trim();
  const password = passInput.value;
  const remember = rememberCheckbox ? rememberCheckbox.checked : true;

  if (!email || !password) {
    loginError.textContent = "Please enter your email and password.";
    return;
  }

  loginError.textContent = "";
  loginBtn.disabled = true;
  loginBtn.textContent = "Signing in\u2026";

  try {
    await loginUser(email, password, remember);
    await window.tracker.storeSet("authTimeMs", Date.now());
    // Persist the preference and the email only \u2014 never the password.
    await window.tracker.storeSet("rememberMe", remember);
    await window.tracker.storeSet("savedEmail", remember ? email : null);
  } catch (err) {
    loginError.textContent = friendlyAuthError(err);
  } finally {
    loginBtn.disabled = false;
    loginBtn.textContent = "Sign in";
  }
}

logoutBtn.addEventListener("click", async () => {
  try {
    if (currentSessionId) {
      await endCurrentSession();
    }
  } catch (err) {
    console.error("Failed to finish session before logout:", err);
  }

  try {
    await window.tracker.storeSet("authTimeMs", null);
    await window.tracker.storeSet("sessionId", null);
    await window.tracker.storeSet("sessionStartTime", null);
    await window.tracker.storeSet("sessionStartedAtMs", null);
    await window.tracker.storeSet("sessionUserId", null);
    await window.tracker.storeSet("sessionElapsedMs", null);
    await window.tracker.storeSet("sessionIdleMs", null);
    await window.tracker.storeSet("sessionPaused", null);
    await window.tracker.storeSet("sessionPersistedAtMs", null);
    await window.tracker.storeSet("sessionSegments", null);
    await window.tracker.storeSet("pendingSessionEndAtMs", null);
    await window.tracker.storeSet("selectedTicket", null);
    await window.tracker.storeSet("linearTickets", null);
    await window.tracker.storeSet("todayNotes", null);
    await window.tracker.storeSet("trackerWeek", null);
  } catch (err) {
    console.error("Failed to clear session state on logout:", err);
  }

  try {
    await logoutUser();
    showToast("Logged out successfully.");
  } catch (err) {
    console.error("Logout failed:", err);
    showToast("Logout failed. Please try again.");
    return;
  }

  clearTimers();
  clearSessionState();
  setInactiveUI();
  showLogin();
});

startBtn.addEventListener("click", async () => {
  if (currentSessionId) return;
  // In note mode an added note is needed; typed but not added: the note box.
  if (noteMode && !isNote(selectedTicket)) {
    picker.focusNote?.();
    return;
  }
  // A ticket (or note) is required, picked today (yesterday's isn't carried over).
  if (!selectedTicket || selectedTicket.pickedDay !== dayKey(Date.now())) {
    if (selectedTicket) {
      selectedTicket = null;
      void saveSelectedTicket();
      renderTicketPicker();
      resetStartButton();
    }
    picker.open();
    return;
  }
  startBtn.disabled = true;
  setStartText("Starting\u2026");
  void window.tracker.logEvent?.("start", "Start clicked");

  if (window.tracker.platform === "darwin") {
    void window.tracker.logEvent?.("start", "checking permissions\u2026");
    const perm = await checkMacOSPermissions();
    void window.tracker.logEvent?.(
      "start",
      `permissions result: ${JSON.stringify(perm)}`,
    );
    if (!perm || perm.timedOut) {
      showToast(
        perm?.timedOut
          ? "Permission check timed out \u2014 please try again."
          : "Could not verify permissions \u2014 please try again.",
      );
      resetStartButton();
      return;
    }
    if (perm.needsRelaunch || perm.missing.length > 0) {
      showToast(
        perm.needsRelaunch
          ? "Relaunch required before starting \u2014 see the banner above."
          : `Can't start \u2014 grant: ${perm.missing.join(", ")}.`,
      );
      resetStartButton();
      return;
    }
  }

  try {
    void window.tracker.logEvent?.(
      "start",
      "permissions OK \u2014 calling createSession (Firestore write)\u2026",
    );
    const SESSION_TIMEOUT = Symbol("session-timeout");
    const sessionId = await withTimeout(
      createSession(currentUser.uid, sessionMeta()),
      15000,
      SESSION_TIMEOUT,
    );
    if (sessionId === SESSION_TIMEOUT) {
      void window.tracker.logEvent?.(
        "start",
        "createSession TIMED OUT after 15s (Firestore write wedged)",
      );
      throw new Error(
        "Starting a session timed out \u2014 the server took too long to respond. Check your network connection (firewall/VPN/proxy) and try again.",
      );
    }
    void window.tracker.logEvent?.(
      "start",
      `createSession returned id=${sessionId}`,
    );
    currentSessionId = sessionId;
    sessionStartTime = Date.now();
    sessionStartedAtMs = sessionStartTime;
    beginSegments(sessionStartTime);
    elapsedBeforePauseMs = 0;
    totalIdleMs = 0;
    isSessionPaused = false;

    await window.tracker.storeSet("sessionId", sessionId);
    await window.tracker.storeSet("sessionStartTime", sessionStartTime);
    await window.tracker.storeSet("sessionStartedAtMs", sessionStartedAtMs);
    await window.tracker.storeSet("sessionUserId", currentUser.uid);
    await window.tracker.storeSet("sessionElapsedMs", elapsedBeforePauseMs);
    await window.tracker.storeSet("sessionIdleMs", totalIdleMs);
    await window.tracker.storeSet("sessionPaused", false);

    startTimer();
    scheduleNextScreenshot();
    scheduleMidnightEnd();
    startIdlePoll();
    renderTodayTotalTime();
    setActiveUI();
    void sendTimerStarted();
  } catch (err) {
    console.error("Failed to start session:", err);
    const friendly = err?.message || "check the console.";
    showToast(`Could not start session \u2014 ${friendly}`);
    showDiagnostic(friendly);
    resetStartButton();
  }
});

stopBtn.addEventListener("click", toggleSessionState);
endBtn.addEventListener("click", () => {
  void endCurrentSession();
});

async function toggleSessionState() {
  if (!currentSessionId) return;

  if (isSessionPaused) {
    await resumeSession();
    return;
  }

  await pauseSession();
}

async function pauseSession(dueToIdle = false, idleMs = null) {
  if (isIdle) {
    exitIdleMode();
  }
  const elapsedAtPauseMs = getElapsedMs();
  if (dueToIdle) {
    const requestedIdleMs = Number.isFinite(Number(idleMs))
      ? Math.max(getIdleThresholdMs(), Number(idleMs))
      : getIdleThresholdMs();
    // Count idle time that triggered the pause (at least the idle threshold)
    totalIdleMs += requestedIdleMs;
    // Record when idle was first detected so we can track the full duration
    idleStartedAtMs = Date.now();
    elapsedBeforePauseMs = elapsedAtPauseMs;
    openSegmentAt("i", Date.now() - requestedIdleMs);
  } else {
    elapsedBeforePauseMs = elapsedAtPauseMs;
    closeSegment(Date.now());
  }
  syncSegments();
  // Update user status in DB
  if (currentSessionId && dueToIdle) {
    void updateUserStatus(currentSessionId, "idle");
  }
  sessionStartTime = null;
  clearInterval(timerInterval);
  timerInterval = null;
  clearTimeout(screenshotTimeout);
  screenshotTimeout = null;
  if (!dueToIdle) {
    stopIdlePoll();
  }
  isSessionPaused = true;
  pausedDueToIdle = dueToIdle;
  if (dueToIdle) {
    isIdle = true;
  }
  renderTimer();
  await persistSessionState();
  setPausedUI();
}

async function resumeSession() {
  if (isPastSessionMidnight()) {
    await endCurrentSession();
    return;
  }

  // Calculate the full idle duration from when idle was first detected until now
  if (idleStartedAtMs !== null && pausedDueToIdle) {
    // Full wall-clock time the user was away
    const fullIdleMs = Date.now() - idleStartedAtMs;
    // Replace the initial threshold with the actual full idle duration
    totalIdleMs = Math.max(totalIdleMs, Math.round(fullIdleMs));
    idleStartedAtMs = null;
  }

  sessionStartTime = Date.now();
  isSessionPaused = false;
  pausedDueToIdle = false;
  isIdle = false;
  openSegmentAt("a", sessionStartTime);
  await persistSessionState();
  startTimer();
  scheduleNextScreenshot();
  scheduleMidnightEnd();
  startIdlePoll();
  setActiveUI();

  // Update user status to active in DB
  if (currentSessionId) {
    void updateUserStatus(currentSessionId, "active");
  }
}

async function endCurrentSession(endTimeMs = null) {
  if (!currentSessionId) return false;

  const candidateEndTime =
    typeof endTimeMs === "number" || typeof endTimeMs === "string"
      ? new Date(endTimeMs)
      : endTimeMs instanceof Date
        ? new Date(endTimeMs.getTime())
        : new Date();
  const endTime = Number.isNaN(candidateEndTime.getTime())
    ? new Date()
    : candidateEndTime;
  const { duration, idleTime } = getSessionTotalsAt(endTime.getTime());

  console.log(
    `[Session End Details] Duration: ${duration}s, Idle: ${idleTime}s, End Time: ${endTime.toISOString()} (${endTime.toLocaleTimeString()})`,
  );

  clearTimers();
  closeSegment(endTime.getTime());

  let firebaseSaved = false;
  try {
    await endSession(
      currentSessionId,
      duration,
      idleTime,
      endTime,
      getEffectiveSessionStartDate(endTime.getTime()),
      segmentLog.filter((seg) => seg.s < endTime.getTime()),
    );
    firebaseSaved = true;
    console.log(
      `[Session End Success] Session ${currentSessionId} successfully saved to Firestore.`,
    );
  } catch (err) {
    console.error(
      "[Session End Error] Failed to end session in Firestore:",
      err,
    );
    return false;
  }

  // Only clear if Firebase save succeeded
  if (firebaseSaved) {
    await clearStoredSession();
    clearSessionState();
    await refreshTodayEndedSeconds();
    renderTodayTotalTime();
    localChange();
    setInactiveUI();
  }

  return firebaseSaved;
}

async function recoverPendingShutdownSession(pendingEndAtMs) {
  if (!currentSessionId || !Number.isFinite(pendingEndAtMs)) {
    return false;
  }

  const effectiveEndAtMs = sessionStartedAtMs
    ? Math.min(getRolloverEndMs(sessionStartedAtMs), pendingEndAtMs)
    : pendingEndAtMs;
  const { duration, idleTime } = getSessionTotalsAt(effectiveEndAtMs);
  const endTime = new Date(effectiveEndAtMs);
  closeSegment(effectiveEndAtMs);
  const savedSegments = segmentLog
    .filter((seg) => seg.s < effectiveEndAtMs)
    .map((seg) => ({ ...seg, e: Math.min(seg.e, effectiveEndAtMs) }));

  try {
    await endSession(
      currentSessionId,
      duration,
      idleTime,
      endTime,
      getEffectiveSessionStartDateAt(effectiveEndAtMs),
      savedSegments,
    );
  } catch (err) {
    console.error("Failed to recover session after shutdown:", err);
    return false;
  }

  await clearStoredSession();
  clearSessionState();
  await refreshTodayEndedSeconds();
  renderTodayTotalTime();
  // No setInactiveUI() here: during boot recovery it would re-enable Start
  // before the auto-started session exists. Callers set the UI.
  showToast("Previous session was closed at the last shutdown time.");
  return true;
}

async function restoreSession() {
  // Recovery below can close yesterday's session and auto-start a new one.
  // A Start click in the meantime would create a second session that this
  // code then forgets, leaving it "active" forever. Every exit path below
  // sets the UI again (or resetStuckButtons does on error).
  startBtn.disabled = true;
  setStartText("Restoring…");

  const sessionId = await window.tracker.storeGet("sessionId");
  const startTime = await window.tracker.storeGet("sessionStartTime");
  const startedAtMs = await window.tracker.storeGet("sessionStartedAtMs");
  const userId = await window.tracker.storeGet("sessionUserId");
  const pendingSessionEndAtMs = Number(
    await window.tracker.storeGet("pendingSessionEndAtMs"),
  );
  const lastPersistedAtMs = Number(
    await window.tracker.storeGet("sessionPersistedAtMs"),
  );
  const elapsedMs = Number(
    (await window.tracker.storeGet("sessionElapsedMs")) ?? 0,
  );
  const idleMs = Number((await window.tracker.storeGet("sessionIdleMs")) ?? 0);
  const paused = Boolean(await window.tracker.storeGet("sessionPaused"));

  if (sessionId && userId === currentUser.uid) {
    const restoredStartTime = Number(startTime);
    currentSessionId = sessionId;
    elapsedBeforePauseMs = elapsedMs;
    totalIdleMs = Math.max(0, idleMs);
    isSessionPaused = paused;
    sessionStartTime = paused ? null : restoredStartTime;
    sessionStartedAtMs = Number.isFinite(Number(startedAtMs))
      ? Number(startedAtMs)
      : restoredStartTime;
    const storedSegments = await window.tracker.storeGet("sessionSegments");
    segmentLog = Array.isArray(storedSegments?.log) ? storedSegments.log : [];
    openSegment = storedSegments?.open ?? null;
    sessionTaskId = openSegment?.t || segmentLog[segmentLog.length - 1]?.t || null;

    // The session being replaced; recovery clears it. Only a session from an
    // earlier day means today's work hasn't started yet (see below).
    const replacedStartedAtMs = sessionStartedAtMs;

    if (pendingSessionEndAtMs) {
      const endpointMs = Number.isFinite(lastPersistedAtMs)
        ? Math.min(pendingSessionEndAtMs, lastPersistedAtMs)
        : pendingSessionEndAtMs;
      const recovered = await recoverPendingShutdownSession(endpointMs);
      if (recovered) {
        await startNewSessionAfterRecovery(replacedStartedAtMs);
        return;
      }

      showToast(
        "Previous session pending recovery — will retry on next start.",
      );
      setInactiveUI();
      return;
    }

    if (
      Number.isFinite(lastPersistedAtMs) &&
      lastPersistedAtMs > sessionStartedAtMs
    ) {
      const recovered = await recoverPendingShutdownSession(lastPersistedAtMs);
      if (recovered) {
        // Auto-start new session after shutdown recovery
        await startNewSessionAfterRecovery(replacedStartedAtMs);
        return;
      }

      showToast(
        "Previous session pending recovery — will retry on next start.",
      );
      setInactiveUI();
      return;
    }

    if (
      Number.isFinite(sessionStartedAtMs) &&
      hasCrossedMidnight(sessionStartedAtMs)
    ) {
      await window.tracker.storeSet("pendingSessionEndAtMs", null);
      await rolloverSessionAfterMidnight();
      return;
    }

    if (isSessionPaused) {
      renderTimer();
      setPausedUI();
      scheduleMidnightEnd();
      return;
    }

    startTimer();
    scheduleNextScreenshot();
    scheduleMidnightEnd();
    startIdlePoll();
    setActiveUI();
    return;
  }

  await window.tracker.storeSet("pendingSessionEndAtMs", null);
  setInactiveUI();
}

async function startNewSessionAfterRecovery(replacedStartedAtMs = null) {
  try {
    const RECOVERY_TIMEOUT = Symbol("session-timeout");
    const sessionId = await withTimeout(
      createSession(currentUser.uid, sessionMeta()),
      15000,
      RECOVERY_TIMEOUT,
    );
    if (sessionId === RECOVERY_TIMEOUT) {
      throw new Error("Starting the recovered session timed out.");
    }
    currentSessionId = sessionId;
    sessionStartTime = Date.now();
    sessionStartedAtMs = sessionStartTime;
    beginSegments(sessionStartTime);
    elapsedBeforePauseMs = 0;
    totalIdleMs = 0;
    isSessionPaused = false;

    await window.tracker.storeSet("sessionId", sessionId);
    await window.tracker.storeSet("sessionStartTime", sessionStartTime);
    await window.tracker.storeSet("sessionStartedAtMs", sessionStartedAtMs);
    await window.tracker.storeSet("sessionUserId", currentUser.uid);
    await window.tracker.storeSet("sessionElapsedMs", elapsedBeforePauseMs);
    await window.tracker.storeSet("sessionIdleMs", totalIdleMs);
    await window.tracker.storeSet("sessionPaused", false);

    startTimer();
    scheduleNextScreenshot();
    scheduleMidnightEnd();
    startIdlePoll();
    await refreshTodayEndedSeconds();
    renderTodayTotalTime();
    setActiveUI();
    showToast("New session started automatically.");
    // Nobody pressed Start, but work started: post "started work" when the
    // session it replaced is from an earlier day (the PC went off with the
    // timer running; 3 Dec: Muzammil, Shariq and Zoya got no message). A
    // session from today (a restart, or the 00:00 split of a late night)
    // means work already started today, so nothing is posted.
    const replacedEarlierDay =
      Number.isFinite(replacedStartedAtMs) &&
      getPkDateString(new Date(replacedStartedAtMs)) < getPkDateString();
    if (replacedEarlierDay) void sendTimerStarted({ onlyFirst: true });
  } catch (err) {
    console.error("Failed to auto-start session after recovery:", err);
    showToast("Session recovered. Please start a new session.");
    setInactiveUI();
  }
}

async function rolloverSessionAfterMidnight() {
  const rolloverEndTime = new Date(getRolloverEndMs(sessionStartedAtMs));
  const { duration: rolloverDuration, idleTime: rolloverIdleTime } =
    getSessionTotalsAt(rolloverEndTime.getTime());

  const rolloverEndMs = rolloverEndTime.getTime();
  closeSegment(rolloverEndMs);
  const rolloverSegments = segmentLog
    .filter((seg) => seg.s < rolloverEndMs)
    .map((seg) => ({ ...seg, e: Math.min(seg.e, rolloverEndMs) }));

  try {
    await endSession(
      currentSessionId,
      rolloverDuration,
      rolloverIdleTime,
      rolloverEndTime,
      new Date(sessionStartedAtMs),
      rolloverSegments,
    );
  } catch (err) {
    console.error("Failed to close previous session at rollover:", err);
  }

  await clearStoredSession();
  clearSessionState();

  const freshSessionId = await createSession(currentUser.uid, sessionMeta());
  currentSessionId = freshSessionId;
  sessionStartTime = Date.now();
  sessionStartedAtMs = sessionStartTime;
  beginSegments(sessionStartTime);
  elapsedBeforePauseMs = 0;
  totalIdleMs = 0;
  isSessionPaused = false;

  await window.tracker.storeSet("sessionId", freshSessionId);
  await window.tracker.storeSet("sessionStartTime", sessionStartTime);
  await window.tracker.storeSet("sessionStartedAtMs", sessionStartedAtMs);
  await window.tracker.storeSet("sessionUserId", currentUser.uid);
  await window.tracker.storeSet("sessionElapsedMs", elapsedBeforePauseMs);
  await window.tracker.storeSet("sessionIdleMs", totalIdleMs);
  await window.tracker.storeSet("sessionPaused", false);

  startTimer();
  scheduleNextScreenshot();
  scheduleMidnightEnd();
  startIdlePoll();
  await refreshTodayEndedSeconds();
  renderTodayTotalTime();
  setActiveUI();
  showToast("Previous session ended at 11:59 PM. New session started.");
}

function startTimer() {
  if (timerInterval) clearInterval(timerInterval);
  renderTimer();
  timerInterval = setInterval(renderTimer, 1000);
  // Persist session state periodically so sudden shutdowns can be recovered
  if (sessionPersistInterval) clearInterval(sessionPersistInterval);
  sessionPersistInterval = setInterval(() => {
    // best-effort, do not block UI
    void persistSessionState();
  }, 15 * 1000);
}

function renderTimer() {
  timerDisplay.textContent = clock(getElapsedMs() / 1000);
  renderTodayTotalTime();
  void persistSessionState();
}

function getLocalDayRange() {
  const now = new Date();
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);

  const dayEnd = new Date(dayStart);
  dayEnd.setDate(dayEnd.getDate() + 1);

  return { dayStart, dayEnd };
}

function isRecentSignIn(user, windowMs = 2 * 60 * 1000) {
  const lastSignInRaw = user?.metadata?.lastSignInTime;
  if (!lastSignInRaw) return false;

  const lastSignInMs = new Date(lastSignInRaw).getTime();
  if (!Number.isFinite(lastSignInMs)) return false;

  return Date.now() - lastSignInMs <= windowMs;
}

async function ensureAuthTimeMs() {
  const storedValue = Number(await window.tracker.storeGet("authTimeMs"));
  if (Number.isFinite(storedValue)) {
    return storedValue;
  }

  const authTimeMs = Date.now();
  await window.tracker.storeSet("authTimeMs", authTimeMs);
  return authTimeMs;
}

function clearNewSessionTimer() {
  clearTimeout(newSessionTimeout);
  newSessionTimeout = null;
}

async function refreshTodayEndedSeconds() {
  if (!currentUser) {
    todayEndedSeconds = 0;
    todayIdleSeconds = 0;
    return;
  }

  const { dayStart, dayEnd } = getLocalDayRange();
  try {
    const summary = await getTodaySessionsSummary(
      currentUser.uid,
      dayStart,
      dayEnd,
    );
    todayEndedSeconds = summary.totalEndedSeconds;
    todayIdleSeconds = summary.totalIdleSeconds;
    todaySessions = summary.sessions.map((session) => ({
      id: session.id,
      start: session.startTime?.getTime() || 0,
      end: session.endTime?.getTime() || Date.now(),
      activeMs: (session.endedSecondsForToday || 0) * 1000,
      idleMs: (session.idleSecondsForToday || 0) * 1000,
      segments: session.segments,
      ended: session.status === "ended",
    }));

    renderSession(); // "Day wrapped" once today's sessions are known
    console.log("Today's sessions summary", {
      date: dayStart.toLocaleDateString(),
      userId: summary.userId,
      count: summary.sessions.length,
      totalEndedSeconds: summary.totalEndedSeconds,
      totalIdleSeconds: summary.totalIdleSeconds,
    });
  } catch (err) {
    console.error("Failed to load today's total time:", err);
  }
}

// Today's manual entries as merged windows (overlaps count once), in ms.
function manualWindows() {
  return mergeWindows(
    manualEntries.map((e) => ({ start: e.start.getTime(), end: e.end.getTime() })),
  );
}

// Tracked active/idle time that today's manual entries replace (INC-192).
function getManualOverrideCuts() {
  if (!manualEntries.length) return { activeCut: 0, idleCut: 0 };
  const now = Date.now();
  // Only ended sessions are in Today's figures (plus the current one, below),
  // so only they can have minutes replaced.
  const sessions = todaySessions.filter((x) => x.ended && x.id !== currentSessionId);
  if (currentSessionId) {
    sessions.push({ start: sessionStartedAtMs || now, end: now, segments: currentSegments(now) });
  }
  return applyManualOverride(sessions, manualWindows());
}

function renderTodayTotalTime() {
  if (!todayTotalTime) return;
  // Show work time only (excluding idle time)
  const trackedIdleMs = getTrackedIdleMs();
  const { activeCut, idleCut } = getManualOverrideCuts();
  const currentSessionWorkMs = Math.max(0, getElapsedMs() - trackedIdleMs);
  const currentSessionSeconds = Math.floor(currentSessionWorkMs / 1000);
  ensureRemovedTimeWatch();
  const totalSeconds = Math.max(
    0,
    todayEndedSeconds +
      currentSessionSeconds -
      Math.floor(activeCut / 1000) -
      Math.floor(removedTodayMs / 1000),
  );
  // Footer: "2h 10m tracked · 12m manual"; the rings add the two.
  todayActiveMin = Math.floor(totalSeconds / 60);
  todayTotalTime.textContent = hm(todayActiveMin);
  if (manualTimeValue) manualTimeValue.textContent = hm(todayManualMin());
  renderTargets();

  // Show idle time: completed idle (from Firebase) + current session idle
  if (todayIdleTime) {
    const currentIdleSeconds = Math.floor(trackedIdleMs / 1000);
    const totalIdleSecs = Math.max(
      0,
      todayIdleSeconds + currentIdleSeconds - Math.floor(idleCut / 1000),
    );
    const ih = Math.floor(totalIdleSecs / 3600);
    const im = Math.floor((totalIdleSecs % 3600) / 60);
    const is = totalIdleSecs % 60;
    todayIdleTime.textContent = `${pad(ih)}h ${pad(im)}m ${pad(is)}s`;
  }
}

function getCurrentIdleMs(referenceMs = Date.now()) {
  if (!isIdle || !Number.isFinite(idleStartedAtMs)) return 0;
  return Math.max(0, referenceMs - idleStartedAtMs);
}

function getTrackedIdleMs(referenceMs = Date.now()) {
  return Math.max(0, totalIdleMs + getCurrentIdleMs(referenceMs));
}

function enterIdleMode(observedIdleMs = 0) {
  if (!currentSessionId || isSessionPaused || isIdle) return;
  const observed = Number(observedIdleMs);
  const now = Date.now();

  isIdle = true;
  // The OS reports time since the last input, which can reach back past this
  // session's start (e.g. to last night after a morning boot). Never count
  // idle from before the session (or the last resume) began.
  idleStartedAtMs = Math.max(
    now - (Number.isFinite(observed) ? Math.max(0, observed) : 0),
    sessionStartTime ?? now,
  );
  openSegmentAt("i", idleStartedAtMs);
  renderSession();
  renderTodayTotalTime();
  void persistSessionState();

  if (currentSessionId) {
    void updateUserStatus(currentSessionId, "idle");
  }
}

function exitIdleMode() {
  if (!isIdle) return;

  totalIdleMs = getTrackedIdleMs();
  isIdle = false;
  idleStartedAtMs = null;
  if (isSessionPaused) closeSegment(Date.now());
  else openSegmentAt("a", Date.now());
  syncSegments();

  renderSession();

  renderTodayTotalTime();
  void persistSessionState();

  if (currentSessionId && !isSessionPaused) {
    void updateUserStatus(currentSessionId, "active");
  }
}

function getElapsedMs() {
  if (!currentSessionId) return 0;
  if (!sessionStartTime) return elapsedBeforePauseMs;
  return elapsedBeforePauseMs + (Date.now() - sessionStartTime);
}

function getWorkTimeMs() {
  if (!currentSessionId) return 0;
  const totalElapsed = getElapsedMs();
  return Math.max(0, totalElapsed - getTrackedIdleMs());
}

function getElapsedMsAt(referenceMs) {
  if (!currentSessionId) return 0;
  if (!sessionStartTime) return elapsedBeforePauseMs;
  return elapsedBeforePauseMs + Math.max(0, referenceMs - sessionStartTime);
}

// The one place a session's saved totals are computed, for every end path
// (End button, quit, next-boot recovery, midnight). Work = elapsed - idle, and
// idle can never exceed elapsed.
// ponytail: idle recorded after endMs (e.g. a recovery capped at 23:59:59 that
// last saved next morning) can't be separated out, only capped. Keep per-day
// idle in the store if exact splits ever matter.
function getSessionTotalsAt(endMs) {
  const elapsedMs = getElapsedMsAt(endMs);
  const idleMs = Math.min(getTrackedIdleMs(endMs), elapsedMs);
  return {
    duration: Math.floor((elapsedMs - idleMs) / 1000),
    idleTime: Math.floor(idleMs / 1000),
  };
}

function getEffectiveSessionStartDate(referenceMs = Date.now()) {
  if (Number.isFinite(sessionStartedAtMs)) {
    return new Date(sessionStartedAtMs);
  }

  return new Date(referenceMs - getElapsedMs());
}

function getEffectiveSessionStartDateAt(referenceMs) {
  if (Number.isFinite(sessionStartedAtMs)) {
    return new Date(sessionStartedAtMs);
  }
  return new Date(referenceMs - getElapsedMsAt(referenceMs));
}

function pad(n) {
  return String(n).padStart(2, "0");
}

const SCREENSHOT_BLOCK_MIN_OFFSET_MS = 1 * 60 * 1000;

function startIdlePoll() {
  stopIdlePoll();
  idlePollInterval = setInterval(async () => {
    if (!currentSessionId) return;

    try {
      // Get actual idle time from system
      const idleSeconds = Number(await window.tracker.getIdleTime());
      const idleMs = Number.isFinite(idleSeconds) ? idleSeconds * 1000 : 0;

      // Debug logging
      console.log("Idle check:", {
        idleSeconds,
        idleMs,
        threshold: getIdleThresholdMs(),
        isIdle,
        isSessionPaused,
        willPause:
          idleMs >= getIdleThresholdMs() && !isIdle && !isSessionPaused,
      });

      // Check if user is idle (past the admin-set idle threshold)
      if (idleMs >= getIdleThresholdMs() && !isIdle && !isSessionPaused) {
        console.log("User is idle, tracking idle time without pausing session");
        enterIdleMode(idleMs); // counted for the portal; not shown here (admins only)
      } else if (
        isIdle &&
        // Back only once there has been input since idle began. A plain
        // "under 15 min" check would end a screen-lock idle 10s after it starts.
        Date.now() - idleMs > idleStartedAtMs + IDLE_INPUT_TOLERANCE_MS &&
        !idleResumeInProgress
      ) {
        console.log("User is active, ending idle state");
        idleResumeInProgress = true;
        try {
          exitIdleMode();
          showToast("Session active again.");
        } finally {
          idleResumeInProgress = false;
        }
      }
    } catch (err) {
      console.error("Idle poll error:", err);
    }
  }, 10000);
}

function stopIdlePoll() {
  clearInterval(idlePollInterval);
  idlePollInterval = null;
}

// The block the next screenshot belongs to, saved with it (INC-222).
let nextScreenshotBlock = null;

function scheduleNextScreenshot() {
  if (screenshotTimeout) clearTimeout(screenshotTimeout);
  if (isSessionPaused) {
    screenshotTimeout = null;
    return;
  }
  const nowElapsed = getElapsedMs();
  const blockMs = getScreenshotBlockMs();

  const currentBlock = Math.floor(nowElapsed / blockMs);
  const currentBlockStart = currentBlock * blockMs;
  const currentWindowStart = currentBlockStart + SCREENSHOT_BLOCK_MIN_OFFSET_MS;

  const targetBlock =
    nowElapsed < currentWindowStart ? currentBlock : currentBlock + 1;
  const targetBlockStart = targetBlock * blockMs;
  const minOffset = targetBlockStart + SCREENSHOT_BLOCK_MIN_OFFSET_MS;
  const maxOffset = targetBlockStart + blockMs;

  const randWindow = Math.max(1, maxOffset - minOffset);
  const targetElapsed = minOffset + Math.floor(Math.random() * randWindow);

  const delay = Math.max(0, targetElapsed - nowElapsed);
  nextScreenshotBlock = {
    blockStartElapsedMs: targetBlockStart,
    blockEndElapsedMs: targetBlockStart + blockMs,
  };
  screenshotTimeout = setTimeout(captureAndUpload, delay);
}

function getNextRolloverMs(referenceMs = Date.now()) {
  const nextRollover = new Date(referenceMs);
  nextRollover.setHours(23, 59, 59, 999);
  if (nextRollover.getTime() <= referenceMs) {
    nextRollover.setDate(nextRollover.getDate() + 1);
  }
  return nextRollover.getTime();
}

function getNextMidnightMs(referenceMs = Date.now()) {
  const nextMidnight = new Date(referenceMs);
  nextMidnight.setHours(0, 0, 0, 0);
  if (nextMidnight.getTime() < referenceMs) {
    nextMidnight.setDate(nextMidnight.getDate() + 1);
  }
  return nextMidnight.getTime();
}

function getRolloverEndMs(startMs) {
  const rolloverEnd = new Date(startMs);
  rolloverEnd.setHours(23, 59, 59, 999);
  if (rolloverEnd.getTime() < startMs) {
    rolloverEnd.setDate(rolloverEnd.getDate() + 1);
  }
  return rolloverEnd.getTime();
}

function hasCrossedMidnight(startMs, referenceMs = Date.now()) {
  const startDate = new Date(startMs);
  const referenceDate = new Date(referenceMs);
  return (
    startDate.getFullYear() !== referenceDate.getFullYear() ||
    startDate.getMonth() !== referenceDate.getMonth() ||
    startDate.getDate() !== referenceDate.getDate()
  );
}

function isPastSessionMidnight(referenceMs = Date.now()) {
  if (!sessionStartedAtMs) return false;
  return hasCrossedMidnight(sessionStartedAtMs, referenceMs);
}

function clearMidnightTimer() {
  clearTimeout(midnightTimeout);
  midnightTimeout = null;
}

function scheduleNewSessionAtRollover(targetTimeMs = null) {
  clearNewSessionTimer();
  if (!currentUser) return;

  const now = Date.now();
  // Use passed target time or calculate from current time
  const midnightTime = targetTimeMs || getNextMidnightMs(now);
  const delay = Math.max(0, midnightTime - now);

  console.log(
    `[New Session Scheduled] Starting at: ${new Date(midnightTime).toISOString()}, delay: ${delay}ms`,
  );

  newSessionTimeout = setTimeout(async () => {
    clearNewSessionTimer();

    // IMPORTANT: Force clear old session ID to ensure new session can start
    if (currentSessionId) {
      console.log(
        `[New Session] WARNING: Clearing leftover sessionId: ${currentSessionId}`,
      );
      currentSessionId = null;
    }

    if (!currentUser) {
      console.log("[New Session] Skipped - user logged out.");
      return;
    }

    try {
      console.log(
        `[New Session] Creating new session at: ${new Date().toISOString()} (${new Date().toLocaleTimeString()})`,
      );
      const ROLLOVER_TIMEOUT = Symbol("session-timeout");
      const sessionId = await withTimeout(
        createSession(currentUser.uid, sessionMeta()),
        15000,
        ROLLOVER_TIMEOUT,
      );
      if (sessionId === ROLLOVER_TIMEOUT) {
        throw new Error("Starting the rollover session timed out.");
      }
      currentSessionId = sessionId;
      sessionStartTime = Date.now();
      sessionStartedAtMs = sessionStartTime;
      beginSegments(sessionStartTime);
      elapsedBeforePauseMs = 0;
      totalIdleMs = 0;
      isSessionPaused = false;

      await window.tracker.storeSet("sessionId", sessionId);
      await window.tracker.storeSet("sessionStartTime", sessionStartTime);
      await window.tracker.storeSet("sessionStartedAtMs", sessionStartedAtMs);
      await window.tracker.storeSet("sessionUserId", currentUser.uid);
      await window.tracker.storeSet("sessionElapsedMs", elapsedBeforePauseMs);
      await window.tracker.storeSet("sessionIdleMs", totalIdleMs);
      await window.tracker.storeSet("sessionPaused", false);

      startTimer();
      scheduleNextScreenshot();
      scheduleMidnightEnd();
      startIdlePoll();
      await refreshTodayEndedSeconds();
      renderTodayTotalTime();
      setActiveUI();
      console.log(`[New Session] Successfully created session: ${sessionId}`);
      showToast("New session started at 12:00 AM.");
    } catch (err) {
      console.error(
        "[New Session Error] Failed to start new session at rollover:",
        err,
      );
      showToast("Could not start new session at 12:00 AM.");
      // Retry in 5 seconds if failed
      newSessionTimeout = setTimeout(
        () => scheduleNewSessionAtRollover(),
        5000,
      );
    }
  }, delay);
}

function scheduleMidnightEnd() {
  clearMidnightTimer();
  if (!currentSessionId) return;

  const now = Date.now();
  const rolloverTime = getNextRolloverMs(now);
  const delay = Math.max(0, rolloverTime - now);

  const newSessionTime = new Date(rolloverTime);
  newSessionTime.setHours(0, 0, 0, 0);
  newSessionTime.setDate(newSessionTime.getDate() + 1);
  const newSessionTimeMs = newSessionTime.getTime();

  midnightTimeout = setTimeout(async () => {
    if (!currentSessionId) return;

    const wasPausedAtRollover = isSessionPaused;

    const isUserActive = !isIdle && !isSessionPaused;
    const hasSessionToEnd = Boolean(currentSessionId);

    console.log(
      `[Midnight Check] User Active: ${isUserActive}, Session Paused: ${isSessionPaused}`,
    );

    const endTime = new Date(rolloverTime);
    console.log(
      `[Session End] Ending session at: ${endTime.toISOString()} (${endTime.toLocaleTimeString()})`,
    );

    if (hasSessionToEnd) {
      try {
        const success = await endCurrentSession(rolloverTime);
        if (success) {
          showToast("Session ended at 11:59:59 PM.");
          console.log(
            "[Session End] Session successfully ended at rollover time.",
          );
        } else {
          console.error("[Session End] Failed to end session at rollover.");
          showToast("Warning: Could not end session at 11:59 PM.");
        }
      } catch (err) {
        console.error("[Session End] Error ending session:", err);
        showToast("Error ending session at 11:59 PM.");
      }
    }

    if (wasPausedAtRollover) {
      console.log(
        "[Session End] Session was paused at rollover; skipping 12:00 AM auto-start.",
      );
      showToast("Paused session ended at 11:59 PM. No new session started.");
      return;
    }

    console.log(
      `[Session End] Now scheduling new session to start at 12:00 AM...`,
    );
    scheduleNewSessionAtRollover(newSessionTimeMs);
  }, delay);
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to load screenshot image"));
    img.src = url;
  });
}

// Each screenshot is stored in three sizes. Heights are per monitor, so a
// multi-monitor capture keeps every screen readable. `height: null` = the
// monitor's real size.
const SCREENSHOT_VERSIONS = [
  { name: "thumb", height: 169, quality: 0.5 },
  { name: "std", height: 720, quality: 0.6 },
  { name: "full", height: null, quality: 0.8 },
];

// Stitches all screens side by side, each at its real size, and encodes every
// version as WebP. Returns { thumb, std, full } blobs.
async function buildScreenshotVersions(screens) {
  if (!Array.isArray(screens) || screens.length === 0) {
    throw new Error("No screenshot data received");
  }

  const images = await Promise.all(screens.map((s) => loadImage(s.dataUrl)));
  const sizes = images.map((img, i) => ({
    width: screens[i].width || img.naturalWidth,
    height: screens[i].height || img.naturalHeight,
  }));
  const fullWidth = sizes.reduce((sum, s) => sum + s.width, 0);
  const fullHeight = Math.max(...sizes.map((s) => s.height));

  const versions = {};
  for (const { name, height, quality } of SCREENSHOT_VERSIONS) {
    const scale = height ? Math.min(1, height / fullHeight) : 1;
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(fullWidth * scale);
    canvas.height = Math.round(fullHeight * scale);
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Failed to prepare screenshot canvas");
    }

    let x = 0;
    images.forEach((img, i) => {
      const width = sizes[i].width * scale;
      ctx.drawImage(img, x, 0, width, sizes[i].height * scale);
      x += width;
    });

    versions[name] = await new Promise((resolve, reject) =>
      canvas.toBlob(
        (blob) =>
          blob ? resolve(blob) : reject(new Error("Failed to encode screenshot")),
        "image/webp",
        quality,
      ),
    );
  }
  return versions;
}

function normalizeCapturedScreens(captureResult) {
  if (!Array.isArray(captureResult)) {
    if (Array.isArray(captureResult?.dataUrls)) {
      return captureResult.dataUrls.map((dataUrl, index) => ({
        screenName: `Screen ${index + 1}`,
        displayId: null,
        dataUrl,
      }));
    }
    return [];
  }

  return captureResult
    .map((item, index) => {
      if (typeof item === "string") {
        return {
          screenName: `Screen ${index + 1}`,
          displayId: null,
          dataUrl: item,
        };
      }

      const dataUrl = item?.dataUrl;
      if (!dataUrl) return null;

      return {
        screenName: item.screenName || `Screen ${index + 1}`,
        displayId: item.displayId ? String(item.displayId) : null,
        dataUrl,
        width: item.width || null,
        height: item.height || null,
      };
    })
    .filter(Boolean);
}

async function captureAndUpload() {
  if (!currentSessionId || !currentUser || isSessionPaused) return;
  const block = nextScreenshotBlock;

  try {
    const captureResult = await window.tracker.takeScreenshot();
    if (
      !captureResult ||
      (Array.isArray(captureResult) && captureResult.length === 0)
    ) {
      throw new Error(
        "Screenshot capture returned no data. Please check Screen Recording permission.",
      );
    }
    const capturedScreens = normalizeCapturedScreens(captureResult);
    const image = await uploadScreenshot(
      await buildScreenshotVersions(capturedScreens),
    );
    const now = new Date();

    const displayIds = capturedScreens
      .map((screen) => screen.displayId)
      .filter(Boolean);
    const activityContexts =
      await window.tracker.getActivityContexts(displayIds);
    const activeContext = activityContexts?.active || {
      summary: "Unknown activity",
    };

    if (activityContexts?.permissionError || activityContexts?.needsRelaunch) {
      await checkMacOSPermissions();
    }

    const perScreenContextMap = new Map(
      (activityContexts?.perScreen || [])
        .filter((item) => item?.displayId)
        .map((item) => [String(item.displayId), item]),
    );

    const screenSummaries = capturedScreens.map((screen) => {
      const perScreen = screen.displayId
        ? perScreenContextMap.get(String(screen.displayId))
        : null;
      const summary =
        perScreen?.summary || activeContext.summary || "Unknown activity";
      return `${screen.screenName}: ${summary}`;
    });
    const combinedSummary = screenSummaries.join(" | ");

    console.log("Screen activities:", screenSummaries);

    await saveScreenshot(
      currentSessionId,
      currentUser.uid,
      image,
      now.toISOString(),
      {
        ...activeContext,
        summary: combinedSummary || activeContext.summary || "Unknown activity",
        screenCount: capturedScreens.length,
        screenSummaries,
      },
      block,
      { t: openSegment?.t || currentTaskId(), deviceId },
    );

    const timeStr = now.toLocaleTimeString("en-US", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    });

    const activityText = combinedSummary ? ` (${combinedSummary})` : "";
    hideDiagnostic();
    showToast(`Screenshot captured at ${timeStr}${activityText}`);
    await window.tracker.showNotification(
      "Team Tracker",
      `Screenshot captured at ${timeStr}${activityText}`,
    );
  } catch (err) {
    console.error("Screenshot capture/upload failed:", err);
    const friendly = friendlyScreenshotError(err);
    showToast(`Screenshot failed: ${friendly}`);
    showDiagnostic(friendly);
    // If it looks like a Screen Recording problem, surface the banner too so
    // the user can grant access or relaunch.
    if (
      window.tracker.platform === "darwin" &&
      /permission|not allowed|screen recording|no screen sources/i.test(
        err?.message || "",
      )
    ) {
      await checkMacOSPermissions();
    }
  } finally {
    scheduleNextScreenshot();
  }
}

function showDashboard(user) {
  loginView.classList.remove("active");
  dashView.classList.add("active");
  const name = user.displayName || (user.email || "").split("@")[0];
  welcomeMsg.textContent = user.email;
  $("account-name").textContent = name;
  $("account-btn").textContent = (name || "?").trim().charAt(0).toUpperCase();
  $("account-btn").setAttribute("aria-label", `Account: ${name}. Settings and sign out`);
  void window.tracker.getAppVersion?.().then((v) => ($("app-version").textContent = v ? `Version ${v}` : ""));
  renderHeaderDate();
  onlineChanged();
  renderSession();
}

// "Wednesday 18 Nov"
function renderHeaderDate() {
  const d = new Date();
  const day = d.toLocaleDateString("en-GB", { weekday: "long" });
  const month = d.toLocaleDateString("en-GB", { month: "short" });
  $("date-label").textContent = `${day} ${d.getDate()} ${month}`;
}

// The account button's menu (not in the design): who's signed in, the log,
// Sign out.
function setAccountMenu(open) {
  $("account-menu").hidden = !open;
  $("account-backdrop").hidden = !open;
  $("account-btn").setAttribute("aria-expanded", open ? "true" : "false");
}
$("account-btn").addEventListener("click", () => setAccountMenu($("account-menu").hidden));
$("account-backdrop").addEventListener("click", () => setAccountMenu(false));
$("account-menu").addEventListener("click", (e) => {
  if (e.target.closest("button")) setAccountMenu(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("account-menu").hidden) setAccountMenu(false);
});
$("new-session-btn").addEventListener("click", () => startBtn.click());

function showLogin() {
  setAccountMenu(false);
  dashView.classList.remove("active");
  loginView.classList.add("active");
  passInput.value = "";
  loginError.textContent = "";
  void prefillRememberedEmail();
}

async function prefillRememberedEmail() {
  try {
    const stored = await window.tracker.storeGet("rememberMe");
    // Default to "on" until the user explicitly opts out, so sessions persist
    // and users don't have to sign in every day.
    const remembered = stored == null ? true : Boolean(stored);
    const savedEmail = await window.tracker.storeGet("savedEmail");
    if (rememberCheckbox) rememberCheckbox.checked = remembered;
    emailInput.value = remembered && savedEmail ? savedEmail : "";
  } catch (err) {
    console.error("Failed to prefill remembered email:", err);
    emailInput.value = "";
  }
}

// ─── Session card (design: Tracking, On a break, Not started; Day wrapped
// after End) ─────────────────────────────────────────────────────────────
const PLAY = "M6 4l10 6-10 6z";
const PAUSE = "M6 4h3v12H6zM11 4h3v12h-3z";
let pausedAtMs = null;
let todayActiveMin = 0;

// "running" | "paused" | "notStarted" | "ended" (the targets' moods).
function sessionState() {
  if (currentSessionId) return isSessionPaused ? "paused" : "running";
  return todaySessions.some((x) => x.ended) && lastEndedMs() ? "ended" : "notStarted";
}
function lastEndedMs() {
  return todaySessions.filter((x) => x.ended).reduce((m, x) => Math.max(m, x.end || 0), 0);
}
const minOfDay = (ms) => {
  const d = new Date(ms);
  return d.getHours() * 60 + d.getMinutes();
};

function renderSession() {
  const state = sessionState();
  const ended = state === "ended";
  $("session-card").hidden = ended;
  $("day-summary").hidden = !ended;
  if (ended) {
    $("ended-at").textContent = t12(minOfDay(lastEndedMs()));
    renderTargets();
    return;
  }
  const [text, color, dot] =
    // Idle time is counted for the portal, not shown here (it matters to
    // admins only).
    state === "running"
      ? ["Tracking", "#34d399", "tt-pulse"]
      : state === "paused"
        ? ["On a break", "#fbbf24", ""]
        : ["Not started", "#a1a1aa", ""];
  $("state-text").textContent = text;
  $("status-text").style.color = color;
  $("state-dot").style.background = color;
  $("state-dot").className = dot;
  let sub = "";
  if (state === "running" && sessionStartedAtMs) sub = `Since ${t12(minOfDay(sessionStartedAtMs))}`;
  else if (state === "paused") sub = pausedAtMs ? `Break · ${hm((Date.now() - pausedAtMs) / 60000)} so far` : "Break";
  else if (state === "notStarted" && Number.isFinite(trackerWeek?.usualStartMin)) sub = `Usually starts ~${t12(trackerWeek.usualStartMin).replace(/ [AP]M$/, "")}`;
  $("session-sub").textContent = sub;
  timerDisplay.style.color = state === "running" ? "#f4f4f5" : state === "notStarted" ? "#52525b" : "#a1a1aa";
  startBtn.hidden = state !== "notStarted";
  stopBtn.hidden = state === "notStarted";
  endBtn.hidden = state === "notStarted";
  $("stop-btn-text").textContent = state === "paused" ? "Resume" : "Pause";
  $("stop-btn-icon").setAttribute("d", state === "paused" ? PLAY : PAUSE);
  renderTargets();
}

function setActiveUI() {
  renderTicketPicker();
  void syncSessionTask();
  // Started, resumed or restored: tell the portal straight away.
  sendHeartbeat();
  pausedAtMs = null;
  stopBtn.disabled = false;
  endBtn.disabled = false;
  renderSession();
}

function setPausedUI() {
  renderTicketPicker();
  pausedAtMs = pausedAtMs || Date.now();
  stopBtn.disabled = false;
  endBtn.disabled = false;
  renderSession();
}

function setInactiveUI() {
  timerDisplay.textContent = clock(0);
  renderTicketPicker();
  pausedAtMs = null;
  resetStartButton();
  stopBtn.disabled = true;
  endBtn.disabled = true;
  renderSession();
}

// ─── Targets: Today and This week, the coaching line, Mon–Fri ─────────────
// The week comes from the portal (/api/tracker/week); today's minutes are the
// live numbers on this computer (active + manual).
let trackerWeek = null;
let weekLoadedAtMs = 0;
// Today changed here (End, manual time, a screenshot deleted): the portal's
// numbers are stale until the week is loaded again, which this asks for.
let localChangeAtMs = 0;
let weekTriedAtMs = 0;
function localChange() {
  localChangeAtMs = Date.now();
  void loadTrackerWeek();
}
let weekTimer = null;

function todayManualMin() {
  return Math.round(manualWindows().reduce((sum, w) => sum + (w.end - w.start), 0) / 60000);
}

async function loadTrackerWeek() {
  if (!currentUser || !window.tracker.getTrackerWeek) return;
  const askedAt = Date.now();
  weekTriedAtMs = askedAt;
  try {
    const token = await currentUser.getIdToken();
    const res = await window.tracker.getTrackerWeek(token);
    // Two loads can overlap (sign-in, then a change): the newer one wins.
    if (res?.ok && res.week?.days?.length && askedAt >= weekLoadedAtMs) {
      trackerWeek = res.week;
      weekLoadedAtMs = askedAt;
      void window.tracker.storeSet("trackerWeek", { uid: currentUser.uid, week: trackerWeek });
    }
  } catch (err) {
    console.error("Failed to load the week:", err);
  }
  renderSession();
}
// The last week shown, so the rings appear straight away (and offline).
async function restoreTrackerWeek(uid) {
  try {
    const saved = await window.tracker.storeGet("trackerWeek");
    if (saved?.uid === uid && saved.week?.mon) trackerWeek = saved.week;
  } catch (_) {}
}
// Every 10 minutes, and when the date changes (checked every 15 seconds,
// which also keeps "Break · Xm so far" current).
function startWeekRefresh() {
  clearInterval(weekTimer);
  weekTimer = setInterval(() => {
    renderHeaderDate();
    if (isSessionPaused) renderSession(); // "Break · 6m so far"
    const today = getPkDateString();
    const due = Date.now() - weekLoadedAtMs > 10 * 60 * 1000 || (trackerWeek && trackerWeek.today !== today);
    // A failed load (offline) is tried again once a minute, not every tick.
    if (due && Date.now() - weekTriedAtMs > 60 * 1000) void loadTrackerWeek();
  }, 15 * 1000); // often enough for "Break · Xm so far"
}
function stopWeekRefresh() {
  clearInterval(weekTimer);
  weekTimer = null;
  trackerWeek = null;
}

const ringHtml = (r) => `
  <div role="img" aria-label="${r.aria}" style="display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 10px 8px 10px; border-radius: 14px; background: #141416; border: 1px solid ${r.cardBorder}">
    <span style="font-size: 11px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; color: #a1a1aa">${r.label}</span>
    <span style="position: relative; width: 98px; height: 98px">
      <svg viewBox="0 0 120 120" width="98" height="98" aria-hidden="true">
        <circle cx="60" cy="60" r="48" fill="none" stroke="#27272a" stroke-width="11"/>
        <circle cx="60" cy="60" r="48" fill="none" stroke="${r.color}" stroke-width="11" stroke-linecap="round" stroke-dasharray="${r.dash}" transform="rotate(-90 60 60)"/>
        ${r.hasExtra ? `<circle cx="60" cy="60" r="48" fill="none" stroke="#a7f3d0" stroke-width="11" stroke-linecap="round" stroke-dasharray="${r.extraDash}" transform="rotate(-90 60 60)"/>` : ""}
        ${r.hasTick ? `<line x1="60" y1="4" x2="60" y2="20" stroke="#f4f4f5" stroke-width="2.5" stroke-linecap="round" transform="rotate(${r.tickDeg} 60 60)"/>` : ""}
      </svg>
      <span style="position: absolute; inset: 0; display: flex; align-items: center; justify-content: center"><span style="display: flex; align-items: baseline; gap: 1px; line-height: 1"><span style="font-size: 24px; font-weight: 700; letter-spacing: -0.02em">${r.pct}</span><span style="font-size: 13px; font-weight: 600; color: #a1a1aa">%</span></span></span>
    </span>
    <span style="display: flex; flex-direction: column; align-items: center; gap: 2px; text-align: center"><span style="font-size: 14px; font-weight: 600; color: #f4f4f5">${r.value} <span style="font-weight: 400; color: #a1a1aa">${r.of}</span></span>
      <span style="display: flex; align-items: center; gap: 5px; font-size: 12px; font-weight: 600; color: ${r.subColor}">${r.met ? '<svg viewBox="0 0 20 20" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d="M4.5 10.5l3.5 3.5 7.5-8"/></svg>' : ""}${r.sub}</span></span>
  </div>`;
const dayHtml = (d) => `
  <span role="listitem" title="${d.title}" style="display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 6px 2px 5px; border-radius: 10px; background: ${d.bg}; border: 1px solid ${d.border}">
    <span style="font-size: 11px; font-weight: 600; color: ${d.labelColor}">${d.label}</span>
    <span aria-hidden="true" style="position: relative; width: 10px; height: 22px; border-radius: 5px; background: ${d.track}; overflow: hidden"><span style="position: absolute; left: 0; right: 0; bottom: 0; height: ${d.fill}; background: ${d.color}"></span><span style="position: absolute; left: 0; right: 0; top: 0; height: ${d.extra}; background: #a7f3d0"></span></span>
    <span style="font-size: 11px; color: ${d.valueColor}; white-space: nowrap">${d.value}</span>
  </span>`;

let lastTargetsHtml = "";
function renderTargets() {
  const section = $("targets");
  if (!section) return;
  // While a session runs: the live numbers here. Otherwise the portal's own
  // (the same rounding as Weekly Hours), once it has today's latest changes.
  const portalToday = trackerWeek?.days?.find((x) => x.today);
  const usePortal =
    !currentSessionId && Number.isFinite(portalToday?.active) && Number.isFinite(portalToday?.manual) && weekLoadedAtMs >= localChangeAtMs;
  const liveMin = usePortal ? portalToday.minutes : todayActiveMin + todayManualMin();
  if (usePortal) {
    todayTotalTime.textContent = hm(portalToday.active);
    if (manualTimeValue) manualTimeValue.textContent = hm(portalToday.manual);
  }
  const days = trackerWeek ? daysFromWeek(trackerWeek, liveMin) : null;
  // Day wrapped: today's total even without the week.
  $("summary-today").textContent = hm(liveMin);
  if (!days) {
    section.hidden = true;
    $("summary-line").textContent = "";
    return;
  }
  const state = sessionState();
  // Saturday or Sunday: the week has no "today"; the Today ring shows it.
  const weekendMin = days.some((d) => d.today) || ![0, 6].includes(new Date().getDay()) ? null : liveMin;
  const t = targets(days, { state, nowMin: minOfDay(Date.now()), weekendMin, noGoal: !trackerWeek.required });
  section.hidden = false;
  $("summary-line").textContent = t.endLine;
  $("summary-line").style.color = t.todayRing.subColor;
  const html = t.rings.map(ringHtml).join("") + "|" + t.week.map(dayHtml).join("");
  if (html !== lastTargetsHtml) {
    lastTargetsHtml = html;
    $("rings").innerHTML = t.rings.map(ringHtml).join("");
    $("week-strip").innerHTML = t.week.map(dayHtml).join("");
  }
  const coach = $("coach");
  coach.hidden = !$("banner").hidden || !t.coach;
  if (!t.coach) return;
  coach.style.background = t.coach.bg;
  coach.style.border = `1px solid ${t.coach.border}`;
  coach.querySelector("svg").setAttribute("stroke", t.coach.color);
  $("coach-icon").setAttribute("d", t.coach.icon);
  $("coach-text").textContent = t.coach.text;
}

// The design's toast: a check, or an amber warning for a problem.
const TOAST_BAD = /couldn't|could not|can't|cannot|failed|error|timed out|try again/i;
function showToast(message) {
  const toast = document.createElement("div");
  toast.className = "toast";
  toast.setAttribute("role", "status");
  const bad = TOAST_BAD.test(message);
  toast.innerHTML = bad
    ? '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="#fbbf24" stroke-width="1.8" aria-hidden="true"><path d="M10 6v5M10 14h.01M10 17.5a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15z"/></svg>'
    : '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="#34d399" stroke-width="2" aria-hidden="true"><path d="M4.5 10.5l3.5 3.5 7.5-8"/></svg>';
  toast.appendChild(document.createTextNode(message));
  toastArea.appendChild(toast);

  requestAnimationFrame(() =>
    requestAnimationFrame(() => toast.classList.add("visible")),
  );

  setTimeout(() => {
    toast.classList.remove("visible");
    setTimeout(() => toast.remove(), 350);
  }, 4000);
}

function clearTimers() {
  clearInterval(timerInterval);
  timerInterval = null;
  clearTimeout(screenshotTimeout);
  screenshotTimeout = null;
  clearMidnightTimer();
  clearNewSessionTimer();
  stopIdlePoll();
  if (sessionPersistInterval) {
    clearInterval(sessionPersistInterval);
    sessionPersistInterval = null;
  }
}

function clearSessionState() {
  currentSessionId = null;
  sessionStartTime = null;
  sessionStartedAtMs = null;
  elapsedBeforePauseMs = 0;
  totalIdleMs = 0;
  isIdle = false;
  isSessionPaused = false;
  pausedDueToIdle = false;
  idleResumeInProgress = false;
  idleStartedAtMs = null;
  segmentLog = [];
  openSegment = null;
  sessionTaskId = null;
}

async function clearStoredSession() {
  await window.tracker.storeSet("sessionId", null);
  await window.tracker.storeSet("sessionStartTime", null);
  await window.tracker.storeSet("sessionStartedAtMs", null);
  await window.tracker.storeSet("sessionUserId", null);
  await window.tracker.storeSet("sessionElapsedMs", null);
  await window.tracker.storeSet("sessionIdleMs", null);
  await window.tracker.storeSet("sessionPaused", null);
  await window.tracker.storeSet("sessionPersistedAtMs", null);
  await window.tracker.storeSet("sessionSegments", null);
  await window.tracker.storeSet("pendingSessionEndAtMs", null);
}

async function persistSessionState() {
  await window.tracker.storeSet("sessionStartTime", sessionStartTime);
  await window.tracker.storeSet("sessionStartedAtMs", sessionStartedAtMs);
  await window.tracker.storeSet("sessionElapsedMs", elapsedBeforePauseMs);
  await window.tracker.storeSet("sessionIdleMs", getTrackedIdleMs());
  await window.tracker.storeSet("sessionPaused", isSessionPaused);
  await window.tracker.storeSet("sessionSegments", { log: segmentLog, open: openSegment });
  await window.tracker.storeSet("sessionPersistedAtMs", Date.now());
}

function friendlyAuthError(err) {
  const map = {
    "auth/user-not-found": "No account found with this email.",
    "auth/wrong-password": "Incorrect password.",
    "auth/invalid-email": "Invalid email address.",
    "auth/invalid-credential": "Invalid email or password.",
    "auth/too-many-requests": "Too many failed attempts. Try again later.",
    "auth/network-request-failed": "Network error. Check your connection.",
    "auth/user-disabled": "This account has been disabled.",
  };
  return map[err.code] || err.message || "Login failed. Please try again.";
}

// ─── Tracker settings + manual time (INC-192) ───────────────────────────────
// Admins set these per person in the portal (Activity Tracker → Tracker
// settings). They apply without a restart.

const manualTimeValue = document.getElementById("today-manual-time");
const manualList = document.getElementById("manual-list");
const manualAddBtn = document.getElementById("manual-add-btn");
const manualDialog = document.getElementById("manual-dialog");
const manualForm = document.getElementById("manual-form");
const manualFrom = document.getElementById("manual-from");
const manualTo = document.getElementById("manual-to");
const manualFor = document.getElementById("manual-for");
const manualNote = document.getElementById("manual-note");
const manualCancel = document.getElementById("manual-cancel");
const manualSave = document.getElementById("manual-save");

let manualDate = null;

// The portal groups activity by Pakistan-time day.
function getPkDateString(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Karachi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function startTrackerSettingsWatch(userId) {
  stopTrackerSettingsWatch();
  stopSettingsWatch = watchTrackerSettings(userId, applyTrackerSettings);
  void loadManualEntries();
  ensureRemovedTimeWatch();
}

// Active time removed today by deleted screenshots (INC-222), kept live so the
// Today total drops as soon as a screenshot is deleted in the portal.
let removedTodayMs = 0;
let removedWatchDate = null;
let stopRemovedWatch = null;

function stopRemovedTimeWatch() {
  if (stopRemovedWatch) stopRemovedWatch();
  stopRemovedWatch = null;
  removedWatchDate = null;
  removedTodayMs = 0;
}

// Starts the watch, or moves it to the new day after midnight.
function ensureRemovedTimeWatch() {
  if (!currentUser) return;
  const today = getPkDateString();
  // Set before starting: the first answer can arrive straight away and render.
  if (removedWatchDate === today) return;
  stopRemovedTimeWatch();
  removedWatchDate = today;
  // Its first answer is what the portal's numbers already include; only a
  // later one (a screenshot deleted while open) is a change here.
  let first = true;
  stopRemovedWatch = watchRemovedTimeForDay(currentUser.uid, today, (ms) => {
    if (!first && ms !== removedTodayMs) localChange();
    first = false;
    removedTodayMs = ms;
    renderTodayTotalTime();
  });
}

function stopTrackerSettingsWatch() {
  stopRemovedTimeWatch();
  if (stopSettingsWatch) stopSettingsWatch();
  stopSettingsWatch = null;
  trackerSettings = { ...TRACKER_SETTINGS_DEFAULTS };
  manualEntries = [];
  closeManualDialog();
  renderManualTime();
}

function applyTrackerSettings(next) {
  const previous = trackerSettings;
  trackerSettings = next;
  console.log("Tracker settings", next);

  // New interval: reschedule the pending screenshot with it.
  if (
    previous.screenshotIntervalMin !== next.screenshotIntervalMin &&
    currentSessionId &&
    !isSessionPaused
  ) {
    scheduleNextScreenshot();
  }

  if (next.manualTimeAllowed && !previous.manualTimeAllowed) {
    void loadManualEntries();
  }
  if (!next.manualTimeAllowed) closeManualDialog();
  renderManualTime();
}

// Today's entries count in the totals even when an admin has turned manual
// time off (it was added before); the setting only decides adding new ones.
async function loadManualEntries() {
  if (!currentUser) return;
  manualDate = getPkDateString();
  try {
    manualEntries = await getManualTimeForDay(currentUser.uid, manualDate);
    renderTodayTotalTime();
  } catch (err) {
    console.error("Failed to load manual time:", err);
    manualEntries = [];
  }
  renderManualTime();
}

function renderManualTime() {
  const show = Boolean(currentUser && trackerSettings.manualTimeAllowed);
  // Footer: the "Manual time" button, or "Manual time is off for you".
  if (manualAddBtn) manualAddBtn.hidden = !show;
  const off = document.getElementById("manual-off");
  if (off) off.hidden = show || !currentUser;
  // A new day: yesterday's entries no longer belong here.
  if (manualDate && manualDate !== getPkDateString()) {
    manualEntries = [];
    void loadManualEntries();
  }
  if (manualTimeValue) manualTimeValue.textContent = hm(todayManualMin());
  if (!show || !manualList) return;

  // The sheet's "Added today" list.
  document.getElementById("manual-entries").hidden = manualEntries.length === 0;
  manualList.replaceChildren(
    ...manualEntries.map((entry) => {
      const item = document.createElement("span");
      item.className = "manual-item";
      const range = `${t12(minOfDay(entry.start.getTime()))} – ${t12(minOfDay(entry.end.getTime()))}`;
      const when = document.createElement("span");
      when.className = "manual-item-when";
      when.textContent = range;
      const note = document.createElement("span");
      note.className = "manual-item-note";
      note.textContent = entry.note && entry.t ? entry.note : `Note · ${entry.note}`;
      note.title = entry.note;
      const dur = document.createElement("span");
      dur.className = "manual-item-dur";
      dur.textContent = hm(entry.minutes);
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "manual-item-delete";
      remove.setAttribute("aria-label", `Remove ${range}`);
      remove.innerHTML =
        '<svg viewBox="0 0 20 20" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15"/></svg>';
      remove.addEventListener("click", () => void removeManualEntry(entry));
      item.append(when, note, dur, remove);
      return item;
    }),
  );
}

// Today's date at the given "HH:MM" (local time).
function todayAt(hhmm) {
  const [h, m] = String(hhmm || "").split(":").map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  const date = new Date();
  date.setHours(h, m, 0, 0);
  return date;
}

// Tracked active time today inside [s, e): manual time replaces it, so
// nothing counts twice.
function trackedActiveMsIn(s, e) {
  const segs = [...todaySessions.filter((x) => x.id !== currentSessionId).flatMap((x) => x.segments || []), ...(currentSessionId ? currentSegments() : [])];
  return segs
    .filter((g) => g.k === "a")
    .reduce((sum, g) => sum + Math.max(0, Math.min(e, g.e) - Math.max(s, g.s)), 0);
}

// The "For" list: a note, then the open tickets (the design's order).
function renderManualFor(defaultValue) {
  const tickets = ticketList.tickets || [];
  const options = [["note", "A note (no ticket)"], ...tickets.map((t) => [t.id, `${t.identifier} · ${t.title}`])];
  manualFor.replaceChildren(
    ...options.map(([value, text]) => {
      const o = document.createElement("option");
      o.value = value;
      o.textContent = text;
      return o;
    }),
  );
  manualFor.value = options.some(([v]) => v === defaultValue) ? defaultValue : "note";
}

// What the sheet would add: { ok, error, len, overlap } (minutes).
function manualCheck() {
  const start = todayAt(manualFrom.value);
  const end = todayAt(manualTo.value);
  const nowMin = minOfDay(Date.now());
  if (!start || !end) return { error: "Pick when you started and finished." };
  const len = Math.round((end - start) / 60000);
  if (len <= 0) return { error: '"To" has to be after "From".' };
  if (end.getTime() > Date.now()) return { error: `Manual time can't go past now (${t12(nowMin)}).` };
  const clash = manualEntries.find((x) => start < x.end && x.start < end);
  if (clash) return { error: `Overlaps time you already added (${t12(minOfDay(clash.start.getTime()))} – ${t12(minOfDay(clash.end.getTime()))}).` };
  if (manualFor.value === "note" && !manualNote.value.trim()) return { error: "Add a short note so your admin knows what it was." };
  const overlap = Math.round(trackedActiveMsIn(start.getTime(), end.getTime()) / 60000);
  return { ok: true, start, end, len, overlap };
}

const INFO_ICON = "M10 9v5M10 6h.01M10 17.5a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15z";
const WARN_ICON = "M10 6v5M10 14h.01M10 17.5a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15z";
function updateManualPreview(message) {
  const c = manualCheck();
  const preview = document.getElementById("manual-preview");
  document.getElementById("manual-note-field").hidden = manualFor.value !== "note";
  const text = message
    ? message
    : c.ok
      ? c.overlap
        ? `${hm(c.len)} of manual time. The tracker already has ${hm(c.overlap)} in that window, which this replaces, so today goes up by ${hm(c.len - c.overlap)}.`
        : `Adds ${hm(c.len)} to today. Your admin sees it as manual time.`
      : c.error;
  const good = c.ok && !message;
  preview.style.background = good ? "rgba(59,130,246,0.1)" : "rgba(245,158,11,0.08)";
  preview.style.color = good ? "#bfdbfe" : "#fbbf24";
  document.getElementById("manual-preview-icon").setAttribute("d", good ? INFO_ICON : WARN_ICON);
  document.getElementById("manual-preview-text").textContent = text;
  manualSave.setAttribute("aria-disabled", c.ok ? "false" : "true");
  manualSave.style.background = c.ok ? "#3b82f6" : "#27272a";
  manualSave.style.color = c.ok ? "#ffffff" : "#71717a";
  manualSave.style.cursor = c.ok ? "pointer" : "not-allowed";
  manualSave.textContent = c.ok ? `Add ${hm(c.len)}` : "Add time";
}

function openManualDialog() {
  if (!trackerSettings.manualTimeAllowed) return;
  manualForm.reset();
  manualSave.disabled = false;
  renderManualFor(selectedTicket && !isNote(selectedTicket) ? selectedTicket.id : "note");
  renderManualTime();
  updateManualPreview();
  manualDialog.hidden = false;
  manualFrom.focus();
}

function closeManualDialog() {
  if (manualDialog) manualDialog.hidden = true;
}

async function submitManualEntry(event) {
  event.preventDefault();
  if (!currentUser || !trackerSettings.manualTimeAllowed) return;
  const c = manualCheck();
  if (!c.ok) {
    updateManualPreview();
    return;
  }
  // For a ticket: the ticket's name as the note, and the ticket saved with it.
  const ticket = manualFor.value === "note" ? null : (ticketList.tickets || []).find((t) => t.id === manualFor.value);
  const note = ticket ? `${ticket.identifier} · ${ticket.title}` : manualNote.value.trim();
  const extra = ticket ? { t: ticket.id, task: taskSnapshot(ticket, Date.now()) } : {};

  manualSave.disabled = true;
  try {
    const date = getPkDateString(c.start);
    const id = await addManualTime(currentUser.uid, { date, start: c.start, end: c.end, note, ...extra });
    const added = { id, start: c.start, end: c.end, minutes: c.len, note, t: extra.t };
    // By id: a reload that already brought it back can't list it twice.
    manualEntries = [...manualEntries.filter((x) => x.id !== id), added].sort((a, b) => a.start - b.start);
    localChange();
    sendTrackerEvent(manualTimeEvent("manual_time.created", added));
    closeManualDialog();
    renderManualTime();
    renderTodayTotalTime();
    showToast(`Added ${hm(c.len - c.overlap)} to today`);
  } catch (err) {
    console.error("Failed to add manual time:", err);
    updateManualPreview("Couldn't save. Check your connection and try again.");
  } finally {
    manualSave.disabled = false;
  }
}

async function removeManualEntry(entry) {
  const range = `${t12(minOfDay(entry.start.getTime()))} – ${t12(minOfDay(entry.end.getTime()))}`;
  if (!window.confirm(`Remove ${range}?`)) return;
  try {
    await deleteManualTime(entry.id);
    manualEntries = manualEntries.filter((x) => x.id !== entry.id);
    localChange();
    sendTrackerEvent(manualTimeEvent("manual_time.deleted", entry));
    renderManualTime();
    renderTodayTotalTime();
    if (!manualDialog.hidden) updateManualPreview();
    showToast("Manual time removed");
  } catch (err) {
    console.error("Failed to delete manual time:", err);
    showToast("Couldn't remove it. Try again.");
  }
}

manualAddBtn?.addEventListener("click", openManualDialog);
manualCancel?.addEventListener("click", closeManualDialog);
document.getElementById("manual-close")?.addEventListener("click", closeManualDialog);
document.getElementById("manual-backdrop")?.addEventListener("click", closeManualDialog);
manualForm?.addEventListener("submit", submitManualEntry);
for (const el of [manualFrom, manualTo, manualNote]) el?.addEventListener("input", () => updateManualPreview());
manualFor?.addEventListener("change", () => updateManualPreview());
manualDialog?.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeManualDialog();
});
