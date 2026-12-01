import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  setPersistence,
  browserLocalPersistence,
  browserSessionPersistence,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  initializeFirestore,
  collection,
  addDoc,
  doc,
  updateDoc,
  serverTimestamp,
  getDocs,
  query,
  where,
  onSnapshot,
  deleteDoc,
  Timestamp,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { firebaseConfig } from "./config.js";

const firebaseApp = initializeApp(firebaseConfig);

export const auth = getAuth(firebaseApp);
// Firestore's default WebChannel transport can hang indefinitely (never
// resolving, never rejecting) inside Electron's file:// renderer — reads
// (one-shot GETs) often succeed while writes/streams wedge forever. FORCING
// long-polling (rather than auto-detecting it, which can itself stall in
// Electron) is the established fix. useFetchStreams:false avoids a separate
// fetch-based streaming path that is also unreliable in Electron.
export const db = initializeFirestore(firebaseApp, {
  experimentalForceLongPolling: true,
  useFetchStreams: false,
});

// Choose how long the Firebase session survives. Local persistence (IndexedDB)
// keeps the user signed in across app restarts ("Remember me"); session
// persistence clears the login when the app closes.
export async function setAuthPersistence(remember) {
  try {
    await setPersistence(
      auth,
      remember ? browserLocalPersistence : browserSessionPersistence,
    );
  } catch (error) {
    console.error("Failed to set auth persistence:", error);
  }
}

export async function loginUser(email, password, remember = true) {
  await setAuthPersistence(remember);
  return signInWithEmailAndPassword(auth, email, password);
}

export function logoutUser() {
  return signOut(auth);
}

export function onAuthChange(callback) {
  return onAuthStateChanged(auth, callback);
}

// `image` = where the files live, e.g. { storage: "s3", s3Path }.
// `block` = the screenshot block it was taken in, in tracked time (ms since the
// session started, pauses excluded). The portal uses it when the screenshot is
// deleted, to remove that block's active time (INC-222).
// `extra.t` = the Linear ticket (issue id) being worked on when it was taken;
// `extra.deviceId` = this computer. Ticket names live once per session in
// sessions/{id}.tasks, not on every screenshot.
export async function saveScreenshot(
  sessionId,
  userId,
  image,
  timestamp,
  activityContext = {},
  block = null,
  extra = {},
) {
  const hasScreenSummaries =
    Array.isArray(activityContext.screenSummaries) &&
    activityContext.screenSummaries.length > 0;

  const screenshotDoc = {
    sessionId,
    userId,
    ...image,
    timestamp,
    activitySummary: activityContext.summary || "Unknown activity",
    createdAt: serverTimestamp(),
  };
  if (
    block &&
    Number.isFinite(block.blockStartElapsedMs) &&
    Number.isFinite(block.blockEndElapsedMs) &&
    block.blockEndElapsedMs > block.blockStartElapsedMs
  ) {
    screenshotDoc.blockStartElapsedMs = block.blockStartElapsedMs;
    screenshotDoc.blockEndElapsedMs = block.blockEndElapsedMs;
    screenshotDoc.blockMs = block.blockEndElapsedMs - block.blockStartElapsedMs;
  }
  if (extra?.t) screenshotDoc.t = extra.t;
  if (extra?.deviceId) screenshotDoc.deviceId = extra.deviceId;

  return addDoc(collection(db, "screenshots"), screenshotDoc);
}

// `meta.task` = { id, snapshot } of the ticket picked before Start; it goes
// into tasks (one snapshot per ticket used in the session) and taskId (the
// current one). `meta.deviceId` / `meta.appVersion` say which computer and
// tracker version wrote the session.
export async function createSession(userId, meta = {}) {
  const data = { userId, startTime: new Date(), status: "active" };
  if (meta.deviceId) data.deviceId = meta.deviceId;
  if (meta.appVersion) data.appVersion = meta.appVersion;
  if (meta.task?.id) {
    data.taskId = meta.task.id;
    data.tasks = { [meta.task.id]: meta.task.snapshot };
  }
  const docRef = await addDoc(collection(db, "sessions"), data);
  return docRef.id;
}

// The person switched ticket (or a reload showed a new status): keep the
// ticket's snapshot, mark it current, and save the blocks, whose new block
// carries the ticket in `t`. One write.
export async function saveSessionTask(sessionId, taskId, snapshot, segments) {
  return updateDoc(doc(db, "sessions", sessionId), {
    [`tasks.${taskId}`]: snapshot,
    taskId,
    ...(Array.isArray(segments) ? { segments } : {}),
  });
}

export async function endSession(
  sessionId,
  duration,
  idleTime,
  endTime,
  startTime,
  segments,
) {
  return updateDoc(doc(db, "sessions", sessionId), {
    startTime,
    endTime,
    duration,
    idleTime,
    status: "ended",
    ...(Array.isArray(segments) ? { segments } : {}),
  });
}

// Heartbeat: the tracker is alive and this session is open. Saves the server
// time and the blocks so far. If the PC shuts down or the app dies, the portal
// ends the session at its last heartbeat after 10 minutes of silence.
export function saveSessionHeartbeat(sessionId, segments) {
  return updateDoc(doc(db, "sessions", sessionId), {
    lastSeenAt: serverTimestamp(),
    segments,
  }).catch((err) => console.error("Failed to save heartbeat:", err));
}

// The session's active/idle blocks so far ([{ k: "a" | "i", s, e }], ms),
// so manual time can replace the exact minutes it covers (INC-192).
export function saveSessionSegments(sessionId, segments) {
  return updateDoc(doc(db, "sessions", sessionId), { segments }).catch((err) =>
    console.error("Failed to save session blocks:", err),
  );
}

function toDateOrNull(value) {
  if (!value) return null;
  if (typeof value?.toDate === "function") return value.toDate();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export async function updateUserStatus(sessionId, status) {
  return updateDoc(doc(db, "sessions", sessionId), {
    status: status,
  });
}

export async function getTodaySessionsSummary(userId, dayStart, dayEnd) {
  const q = query(collection(db, "sessions"), where("userId", "==", userId));
  const snapshot = await getDocs(q);

  const sessions = [];
  let totalEndedSeconds = 0;
  let totalIdleSeconds = 0;
  const dayStartMs = dayStart.getTime();
  const dayEndMs = dayEnd.getTime();

  snapshot.forEach((item) => {
    const data = item.data();
    const startDate = toDateOrNull(data?.startTime);
    const endDate = toDateOrNull(data?.endTime);
    const status = data?.status || "unknown";

    if (!startDate) return;

    let duration = Number(data?.duration ?? 0);
    if (!Number.isFinite(duration) && startDate && endDate) {
      duration = Math.floor((endDate.getTime() - startDate.getTime()) / 1000);
    }

    const normalizedDuration = Math.max(0, Math.floor(duration || 0));

    const markerDate = endDate || startDate;
    const touchesToday =
      Math.min(endDate?.getTime() || startDate.getTime(), dayEndMs) >
      Math.max(startDate.getTime(), dayStartMs);

    let endedSecondsForToday = 0;
    let idleSecondsForToday = 0;
    if (status === "ended") {
      if (touchesToday) {
        endedSecondsForToday = normalizedDuration;
        totalEndedSeconds += endedSecondsForToday;
        // Sum idle time from saved idleTime field (same date filter)
        const sessionIdle = Math.max(
          0,
          Math.floor(Number(data?.idleTime ?? 0)),
        );
        if (Number.isFinite(sessionIdle)) {
          idleSecondsForToday = sessionIdle;
          totalIdleSeconds += sessionIdle;
        }
      }
    }

    if (!markerDate && !touchesToday) return;
    if (!touchesToday && (markerDate < dayStart || markerDate >= dayEnd))
      return;

    sessions.push({
      id: item.id,
      userId: data?.userId || userId,
      status,
      duration: normalizedDuration,
      endedSecondsForToday,
      idleSecondsForToday,
      segments: Array.isArray(data?.segments) ? data.segments : null,
      startTime: startDate,
      endTime: endDate,
    });
  });

  sessions.sort(
    (a, b) => (a.startTime?.getTime() || 0) - (b.startTime?.getTime() || 0),
  );

  return {
    userId,
    dayStart,
    dayEnd,
    sessions,
    totalEndedSeconds: Math.max(0, totalEndedSeconds),
    totalIdleSeconds: Math.max(0, totalIdleSeconds),
  };
}

// ─── Tracker settings (set by admins in the portal) ─────────────────────────

export const TRACKER_SETTINGS_DEFAULTS = Object.freeze({
  manualTimeAllowed: false,
  screenshotIntervalMin: 10,
  idleThresholdMin: 15,
});
const SCREENSHOT_INTERVAL_OPTIONS = [5, 10, 15, 20, 25, 30];
const IDLE_THRESHOLD_OPTIONS = [5, 10, 15, 20, 30];

export function normalizeTrackerSettings(raw) {
  const shot = Number(raw?.screenshotIntervalMin);
  const idle = Number(raw?.idleThresholdMin);
  return {
    manualTimeAllowed: raw?.manualTimeAllowed === true,
    screenshotIntervalMin: SCREENSHOT_INTERVAL_OPTIONS.includes(shot)
      ? shot
      : TRACKER_SETTINGS_DEFAULTS.screenshotIntervalMin,
    idleThresholdMin: IDLE_THRESHOLD_OPTIONS.includes(idle)
      ? idle
      : TRACKER_SETTINGS_DEFAULTS.idleThresholdMin,
  };
}

// Calls onChange with this user's settings now and whenever an admin changes
// them (1 read at start, 1 per change). Falls back to the defaults on error.
// Returns a function that stops listening.
export function watchTrackerSettings(userId, onChange) {
  return onSnapshot(
    doc(db, "trackerSettings", userId),
    (snap) => onChange(normalizeTrackerSettings(snap.exists() ? snap.data() : null)),
    (error) => {
      console.error("Failed to load tracker settings:", error);
      onChange({ ...TRACKER_SETTINGS_DEFAULTS });
    },
  );
}

// ─── Time removed by deleted screenshots (INC-222) ──────────────────────────
// The portal saves one removedTime record per deleted screenshot, with the
// active time it removed and the session's Pakistan date. Calls onChange with
// the day's total (ms) now and whenever a screenshot is deleted. Returns a
// function that stops listening.
export function watchRemovedTimeForDay(userId, date, onChange) {
  return onSnapshot(
    query(
      collection(db, "removedTime"),
      where("userId", "==", userId),
      where("date", "==", date),
    ),
    (snapshot) =>
      onChange(
        snapshot.docs.reduce(
          (total, item) => total + Math.max(0, Number(item.data().activeMs) || 0),
          0,
        ),
      ),
    (error) => {
      console.error("Failed to load removed time:", error);
      onChange(0);
    },
  );
}

// ─── Manual time (only when an admin has allowed it) ────────────────────────
// One document per entry. `date` is the Pakistan-time day (YYYY-MM-DD) the
// portal groups activity by.

export async function getManualTimeForDay(userId, date) {
  const q = query(
    collection(db, "manualTime"),
    where("userId", "==", userId),
    where("date", "==", date),
  );
  const snapshot = await getDocs(q);
  return snapshot.docs
    .map((item) => {
      const data = item.data();
      return {
        id: item.id,
        start: toDateOrNull(data.start),
        end: toDateOrNull(data.end),
        minutes: Number(data.minutes) || 0,
        note: typeof data.note === "string" ? data.note : "",
        t: typeof data.t === "string" ? data.t : null,
      };
    })
    .filter((entry) => entry.start && entry.end)
    .sort((a, b) => a.start - b.start);
}

// t/task: the Linear ticket the time was for (the "For" field), saved like a
// session's task so the portal can show it on that ticket.
export async function addManualTime(userId, { date, start, end, note, t, task }) {
  const docRef = await addDoc(collection(db, "manualTime"), {
    userId,
    date,
    start: Timestamp.fromDate(start),
    end: Timestamp.fromDate(end),
    minutes: Math.round((end.getTime() - start.getTime()) / 60000),
    note,
    ...(t ? { t, task } : {}),
    createdAt: serverTimestamp(),
  });
  return docRef.id;
}

export function deleteManualTime(entryId) {
  return deleteDoc(doc(db, "manualTime", entryId));
}
