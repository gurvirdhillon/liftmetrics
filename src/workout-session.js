// Pure helpers for the workout logging flow. No DOM access, so they can be unit tested.

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const KG_PER_LB = 0.45359237;

export function localDate(value = Date.now()) {
  const date = new Date(value);
  const pad = (number) => String(number).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function toNumber(value) {
  if (value === "" || value == null) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

// "4 x 8-12" -> 4 sets of 8. Timed work such as "3 x 30 sec" or "15 mins" has no rep count.
export function parsePrescription(text) {
  const match = String(text ?? "").match(/(\d+)\s*[x×]\s*(\d+)(?:\s*[-–]\s*\d+)?\s*(s|secs?|seconds?|m|mins?|minutes?)?\b/i);
  if (!match) return { sets: 1, reps: null };
  return { sets: Math.max(1, Number(match[1])), reps: match[3] ? null : Number(match[2]) };
}

// "90 sec" -> 90, "1 min easy between" -> 60, "Moderate" -> null
export function parseRest(text) {
  const match = String(text ?? "").match(/(\d+(?:\.\d+)?)\s*(m|mins?|minutes?|s|secs?|seconds?)?\b/i);
  if (!match) return null;
  const seconds = Number(match[1]) * (/^m/i.test(match[2] || "") ? 60 : 1);
  return seconds > 0 ? Math.round(seconds) : null;
}

// Pace is stored as decimal minutes per km, so "5:12" becomes 5.2.
export function parsePace(text) {
  const value = String(text ?? "").trim();
  if (!value) return null;
  const clock = value.match(/^(\d{1,3}):([0-5]\d)$/);
  if (clock) return Number((Number(clock[1]) + Number(clock[2]) / 60).toFixed(2));
  return /^\d{1,3}(\.\d+)?$/.test(value) ? Number(value) : NaN;
}

export function convertWeight(value, from, to) {
  if (value == null || from === to) return value;
  const converted = to === "lbs" ? value / KG_PER_LB : value * KG_PER_LB;
  return Math.round(converted * 2) / 2;
}

// Today's session if there is one, otherwise the next scheduled day.
export function pickPlanSession(plan, now = new Date()) {
  const sessions = plan?.sessions || [];
  if (!sessions.length) return null;
  const today = now.getDay();
  const scheduled = sessions
    .map((session, index) => ({ session, index, day: DAYS.indexOf(String(session.day || "").trim().slice(0, 3).toLowerCase()) }))
    .filter((item) => item.day >= 0)
    .map((item) => ({ ...item, daysAway: (item.day - today + 7) % 7 }))
    .sort((a, b) => a.daysAway - b.daysAway || a.index - b.index);
  if (!scheduled.length) return { session: sessions[0], index: 0, isToday: false, isScheduled: false };
  const { session, index, daysAway } = scheduled[0];
  return { session, index, isToday: daysAway === 0, isScheduled: true };
}

export function inferPlanWorkoutType(session) {
  const name = String(session?.name || "");
  if (/cardio/i.test(name)) return "Cardio";
  if (/^mobility recovery$/i.test(name.trim())) return "Mobility";
  return "Strength";
}

function isPlaceholder(name, workoutType) {
  return name === `${workoutType} session`;
}

// One item per exercise. A session can hold several rows for one exercise when
// the weight or reps changed between sets; the heaviest row becomes the target.
export function summariseWorkoutExercises(workout) {
  const byName = new Map();
  const rows = [...(workout?.exercises || [])].sort((a, b) => Number(a.entry_id || 0) - Number(b.entry_id || 0));
  for (const row of rows) {
    if (!row.exercise_name || isPlaceholder(row.exercise_name, workout.workout_type)) continue;
    const key = row.exercise_name.trim().toLowerCase();
    const weight = toNumber(row.weight_value);
    const unit = row.weight_unit === "lbs" ? "lbs" : "kg";
    const sets = Math.max(1, Math.round(toNumber(row.sets) || 1));
    const item = byName.get(key);
    if (!item) {
      byName.set(key, { name: row.exercise_name, externalId: row.exercise_external_id || "", sets, reps: toNumber(row.reps), weight, unit });
      continue;
    }
    item.sets += sets;
    if ((convertWeight(weight, unit, "kg") || 0) > (convertWeight(item.weight, item.unit, "kg") || 0)) {
      Object.assign(item, { reps: toNumber(row.reps), weight, unit });
    }
  }
  return [...byName.values()];
}

// Most recent performance of each exercise, newest first.
export function recentExercises(workouts) {
  const seen = new Map();
  for (const workout of workouts || []) {
    for (const exercise of summariseWorkoutExercises(workout)) {
      const key = exercise.name.trim().toLowerCase();
      if (!seen.has(key)) seen.set(key, exercise);
    }
  }
  return [...seen.values()];
}

// The API stores sets, reps and weight per row, so identical sets share a row
// and a change of weight or reps starts a new one.
export function buildExerciseRows(exercises) {
  const rows = [];
  for (const exercise of exercises || []) {
    const groups = new Map();
    for (const set of exercise.logged || []) {
      const weight = set.weight || null;
      const reps = set.reps || null;
      const key = `${reps}|${weight}|${set.unit}`;
      const row = groups.get(key);
      if (row) row.sets += 1;
      else groups.set(key, {
        exercise_name: exercise.name,
        exercise_external_id: exercise.externalId || null,
        sets: 1,
        reps,
        weight_value: weight,
        weight_unit: set.unit
      });
    }
    rows.push(...groups.values());
  }
  return rows;
}

export function totalVolume(exercises, unit) {
  const total = (exercises || []).flatMap((exercise) => exercise.logged || [])
    .reduce((sum, set) => {
      const weight = set.weight || 0;
      const inUnit = set.unit === unit ? weight : unit === "lbs" ? weight / KG_PER_LB : weight * KG_PER_LB;
      return sum + inUnit * (set.reps || 0);
    }, 0);
  return Math.round(total);
}

// If the app was left open long after the last action, stop counting at that action.
export function timerMinutes({ startedAt, lastActivityAt }, now = Date.now()) {
  const idle = now - lastActivityAt > 60 * 60 * 1000;
  return Math.max(1, Math.round(((idle ? lastActivityAt : now) - startedAt) / 60_000));
}
