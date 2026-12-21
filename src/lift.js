import { authenticatedFetch, getAuthenticatedUser, login } from "./auth.js";
import {
  buildExerciseRows, convertWeight, inferPlanWorkoutType, localDate, parsePace, parsePrescription, parseRest,
  pickPlanSession, recentExercises, summariseWorkoutExercises, timerMinutes, toNumber, totalVolume
} from "./workout-session.js";

const PENDING_PLAN_KEY = "liftmetrics_active_plan_session";
const UNIT_KEY = "liftmetrics:weight-unit";
const DEFAULT_REST = 90;
const RESUME_WINDOW_MS = 3 * 60 * 60 * 1000;
const WORKOUT_TYPES = [["Strength", "dumbbell"], ["Cardio", "run"], ["HIIT", "flame"], ["Mobility", "stretch"], ["Sports", "ball"], ["Recovery", "leaf"]];
const COMMON_EXERCISES = ["Bench Press", "Squat", "Deadlift", "Overhead Press", "Barbell Row", "Pull Ups", "Lat Pulldown", "Bicep Curl", "Tricep Extension", "Leg Press", "Leg Curl", "Leg Extension", "Calf Raise"];
// Limits match the column sizes in workout_sessions and exercise_entries.
const STEPPERS = {
  targetSets: { label: "Sets", step: () => 1, max: 99, decimals: false },
  reps: { label: "Reps", step: () => 1, max: 999, decimals: false },
  weight: { label: "Weight", step: (unit) => (unit === "lbs" ? 5 : 2.5), max: 9999, decimals: true }
};

const app = document.querySelector("#app");
const toast = document.querySelector("#toast");
const exerciseSheet = document.querySelector("#exercise-sheet");
const exerciseSearch = document.querySelector("#exercise-search");
const exerciseResults = document.querySelector("#exercise-results");
const optionsSheet = document.querySelector("#options-sheet");

let draftKey = null;
let workout = null; // The workout being logged. Saved to localStorage after every change.
let draftSaved = true;
let saving = false;
let history = [];
let planOption = null;
let startChoice = null;
let startType = "Strength";
let searchTimer = null;
let toastTimer = null;
let searchMatches = [];

/* ---------- Small helpers ---------- */

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>'"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[character]);
}

const icon = (name) => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

function formatDate(value) {
  const label = new Date(`${value}T00:00:00`).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
  return value === localDate() ? `Today, ${label}` : label;
}

function formatClock(totalSeconds) {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const parts = [Math.floor(seconds / 60) % 60, seconds % 60];
  if (seconds >= 3600) parts.unshift(Math.floor(seconds / 3600));
  return parts.map((part) => String(part).padStart(2, "0")).join(":");
}

function formatSet({ reps, weight, unit }) {
  return [weight ? `${weight} ${unit}` : null, reps ? `${reps} reps` : null].filter(Boolean).join(" × ") || "Done";
}

function showToast(message) {
  window.clearTimeout(toastTimer);
  toast.textContent = message;
  toast.classList.add("is-visible");
  toastTimer = window.setTimeout(() => toast.classList.remove("is-visible"), 2200);
}

function setView(name, html) {
  document.body.dataset.view = name;
  app.innerHTML = html;
}

/* ---------- Draft ---------- */

function readDraft() {
  try {
    const draft = JSON.parse(localStorage.getItem(draftKey) || "null");
    return draft?.version === 1 && Array.isArray(draft.exercises) ? draft : null;
  } catch {
    return null;
  }
}

function saveDraft() {
  if (!workout) return;
  workout.lastActivityAt = Date.now();
  try {
    localStorage.setItem(draftKey, JSON.stringify(workout));
    draftSaved = true;
  } catch (error) {
    console.warn("Could not save workout draft:", error);
    draftSaved = false;
  }
  const pill = document.querySelector("#draft-pill");
  if (pill) pill.outerHTML = draftPill();
}

function clearDraft() {
  workout = null;
  localStorage.removeItem(draftKey);
}

function draftPill() {
  return draftSaved
    ? `<span id="draft-pill" class="saved-pill">${icon("check")}Draft saved</span>`
    : `<span id="draft-pill" class="saved-pill is-error">Draft not saved</span>`;
}

function preferredUnit() {
  return localStorage.getItem(UNIT_KEY) === "lbs" ? "lbs" : "kg";
}

/* ---------- Creating a workout ---------- */

function makeExercise({ name, externalId = "", sets, reps, weight, unit, rest = DEFAULT_REST, target = "" }, sessionUnit) {
  const last = recentExercises(history).find((item) => sameName(item.name, name));
  const source = weight === undefined && last ? last : { weight, unit };
  return {
    id: crypto.randomUUID(),
    name,
    externalId: externalId || last?.externalId || "",
    targetSets: sets ?? last?.sets ?? 3,
    reps: reps === undefined ? last?.reps ?? 8 : reps,
    weight: convertWeight(source.weight ?? null, source.unit || sessionUnit, sessionUnit),
    rest,
    target,
    last: last ? formatSet(last) : "",
    logged: []
  };
}

function createWorkout(workoutType, { exercises = [], plan = null, unit = preferredUnit() } = {}) {
  const now = Date.now();
  const items = exercises.map((exercise) => makeExercise(exercise, unit));
  return {
    version: 1,
    submissionId: crypto.randomUUID(),
    step: "active",
    startedAt: now,
    startDate: localDate(now),
    lastActivityAt: now,
    date: localDate(now),
    unit,
    workoutType,
    plan,
    exercises: items,
    openId: items[0]?.id || null,
    cardio: { distance: "", distanceUnit: "km", calories: "", pace: "" },
    finish: { duration: "", durationEdited: false, feeling: "5", avgBpm: "", maxBpm: "", water: "" },
    rest: null
  };
}

function planWorkout({ planId, sessionIndex, session }, workoutType) {
  return createWorkout(workoutType, {
    plan: planId == null ? null : { planId, sessionIndex, name: session.name },
    exercises: session.exercises.map((exercise) => ({
      name: exercise.name,
      ...parsePrescription(exercise.prescription),
      rest: parseRest(exercise.rest),
      target: [exercise.prescription, exercise.rest].filter(Boolean).join(" · ")
    }))
  });
}

function startWorkout() {
  if (startChoice === "resume") {
    workout = readDraft();
    return workout ? renderWorkout() : renderStart();
  }
  if (readDraft() && !window.confirm("Starting a new workout will discard the one you have in progress. Continue?")) return;
  if (startChoice === "plan") workout = planWorkout(planOption, startType);
  else if (startChoice === "repeat") workout = createWorkout(startType, { exercises: summariseWorkoutExercises(history[0]) });
  else workout = createWorkout(startType);
  saveDraft();
  renderWorkout();
}

/* ---------- Start screen ---------- */

function startOptions() {
  const options = [];
  const draft = readDraft();
  if (draft) {
    const sets = draft.exercises.reduce((sum, exercise) => sum + exercise.logged.length, 0);
    options.push({ id: "resume", icon: "play", title: "Resume workout", detail: `${draft.workoutType} · ${formatDate(draft.date)} · ${plural(sets, "set")} logged`, type: draft.workoutType });
  }
  if (planOption) {
    const { session, isToday, isScheduled } = planOption;
    const when = isToday ? "Today" : isScheduled ? `Next up, ${session.day}` : session.day;
    options.push({ id: "plan", icon: "calendar", title: isToday ? "Continue my plan" : "Follow my plan", detail: `${session.name} · ${when}`, type: inferPlanWorkoutType(session) });
  }
  if (history[0]) {
    const exercises = summariseWorkoutExercises(history[0]);
    const detail = exercises.length ? `${exercises[0].name}${exercises.length > 1 ? ` + ${exercises.length - 1} more` : ""}` : history[0].workout_type;
    options.push({ id: "repeat", icon: "repeat", title: "Repeat last workout", detail, type: history[0].workout_type });
  }
  options.push({ id: "empty", icon: "plus", title: "Start empty", detail: "Log a custom session", type: "Strength" });
  return options;
}

function selectStart(id, options = startOptions()) {
  const option = options.find((item) => item.id === id) || options[0];
  startChoice = option.id;
  startType = WORKOUT_TYPES.some(([type]) => type === option.type) ? option.type : "Strength";
}

function renderStart() {
  const options = startOptions();
  selectStart(options.some((option) => option.id === startChoice) ? startChoice : null, options);
  const restDay = planOption?.isScheduled && !planOption.isToday;
  setView("start", `<div class="view">
    <header class="start-heading">
      <p class="eyebrow">LOG WORKOUT</p>
      <h1>${restDay ? "Not a scheduled day" : "Ready to train?"}</h1>
      <p class="muted">${restDay ? "Training anyway? Pick up your next session early, or log something else." : "Choose how you want to start."}</p>
    </header>
    <div class="choices" role="radiogroup" aria-label="How to start">
      ${options.map((option) => `<label class="choice"><input type="radio" name="start" value="${option.id}" ${option.id === startChoice ? "checked" : ""}>
        <span>${icon(option.icon)}<span><strong>${escapeHtml(option.title)}</strong><small>${escapeHtml(option.detail)}</small></span><i class="tick">${icon("check")}</i></span></label>`).join("")}
    </div>
    <fieldset class="chips" id="type-picker" ${startChoice === "resume" ? "hidden" : ""}>
      <legend>Session type</legend>
      <div class="chip-grid">${WORKOUT_TYPES.map(([type, name]) => `<label class="chip"><input type="radio" name="type" value="${type}" ${type === startType ? "checked" : ""}><span>${icon(name)}${type}</span></label>`).join("")}</div>
    </fieldset>
    ${planOption ? `<a class="plan-link" href="plan.html">View full plan</a>` : ""}
    <div class="start-actions"><button type="button" class="btn btn-primary" data-action="start" id="start-button">${startChoice === "resume" ? "Resume workout" : "Start workout"}</button></div>
  </div>`);
}

/* ---------- Active workout ---------- */

const isPast = () => workout.date !== workout.startDate;
const isDone = (exercise) => exercise.logged.length >= exercise.targetSets;

function renderWorkout() {
  if (workout.step === "finish") renderFinish();
  else renderActive();
}

function stepper(exercise, field, large = false) {
  const { label, max, decimals } = STEPPERS[field];
  const name = field === "weight" ? `${label} (${workout.unit})` : label;
  const id = `${field}-${exercise.id}`;
  const button = (direction, symbol, verb) => `<button type="button" data-action="step" data-field="${field}" data-id="${exercise.id}" data-direction="${direction}" aria-label="${verb} ${label.toLowerCase()}">${icon(symbol)}</button>`;
  return `<div class="stepper ${large ? "stepper-large" : ""}"><label for="${id}">${name}</label>
    <div class="stepper-row">${button(-1, "minus", "Decrease")}
      <input id="${id}" type="number" min="${field === "targetSets" ? 1 : 0}" max="${max}" step="${decimals ? "any" : 1}" inputmode="${decimals ? "decimal" : "numeric"}" placeholder="–" value="${exercise[field] ?? ""}" data-field="${field}" data-id="${exercise.id}">
      ${button(1, "plus", "Increase")}</div></div>`;
}

function exerciseCard(exercise) {
  const open = exercise.id === workout.openId;
  const done = isDone(exercise);
  const count = exercise.logged.length;
  const remaining = exercise.targetSets - count;
  const summary = count ? `${count} of ${exercise.targetSets} sets · ${formatSet(exercise.logged.at(-1))}`
    : `${plural(exercise.targetSets, "set")}${exercise.reps || exercise.weight ? ` · ${formatSet({ ...exercise, unit: workout.unit })}` : ""}`;
  return `<section class="card exercise-card ${open ? "is-open" : ""} ${done ? "is-done" : ""}">
    <button type="button" class="exercise-head" data-action="toggle" data-id="${exercise.id}" aria-expanded="${open}">
      <span class="exercise-badge">${icon(done ? "check" : "dumbbell")}</span>
      <span><strong>${escapeHtml(exercise.name)}</strong><small>${escapeHtml(summary)}</small></span>${icon("chevron")}
    </button>
    ${open ? `<div class="exercise-body">
      ${exercise.target || exercise.last ? `<p class="hint">${[exercise.target && `Target: ${escapeHtml(exercise.target)}`, exercise.last && `Last time: ${escapeHtml(exercise.last)}`].filter(Boolean).join("<br>")}</p>` : ""}
      ${stepper(exercise, "weight", true)}
      <div class="stepper-pair">${stepper(exercise, "targetSets")}${stepper(exercise, "reps")}</div>
      <div class="progress"><span>${count} / ${exercise.targetSets} sets completed</span><div class="progress-track"><i style="width:${Math.min(100, (count / exercise.targetSets) * 100)}%"></i></div></div>
      <button type="button" class="btn btn-mint" data-action="save-set" data-id="${exercise.id}">${icon("check")}${done ? "Save extra set" : `Save set ${count + 1}`}</button>
      ${count ? `<ul class="logged-sets">${exercise.logged.map((set, index) => `<li><button type="button" data-action="remove-set" data-id="${exercise.id}" data-index="${index}" aria-label="Remove set ${index + 1}, ${escapeHtml(formatSet(set))}">${escapeHtml(formatSet(set))} ✕</button></li>`).join("")}</ul>` : ""}
      <div class="card-links">
        <button type="button" class="btn btn-text btn-danger" data-action="remove-exercise" data-id="${exercise.id}">Remove</button>
        ${remaining > 1 ? `<button type="button" class="btn btn-text" data-action="save-all" data-id="${exercise.id}">Save all ${remaining} sets</button>` : ""}
      </div>
    </div>` : ""}
  </section>`;
}

function cardioCard() {
  const { distance, distanceUnit, calories, pace } = workout.cardio;
  const [, typeIcon] = WORKOUT_TYPES.find(([type]) => type === workout.workoutType);
  return `<section class="card cardio-card">
    <div class="cardio-title">${icon(typeIcon)}<div><h2>${workout.workoutType}</h2><p class="hint">All optional. Fill these in when you finish.</p></div></div>
    <div class="field-with-unit"><label class="field">Distance<input type="number" data-group="cardio" data-name="distance" min="0" max="99999" step="any" inputmode="decimal" value="${escapeHtml(distance)}"></label>
      <div class="segmented" role="radiogroup" aria-label="Distance unit">${["km", "miles"].map((unit) => `<label><input type="radio" name="distance-unit" value="${unit}" ${unit === distanceUnit ? "checked" : ""}><span>${unit}</span></label>`).join("")}</div></div>
    <div class="field-grid">
      <label class="field">Calories (kcal)<input type="number" data-group="cardio" data-name="calories" min="0" max="9999" step="any" inputmode="numeric" value="${escapeHtml(calories)}"></label>
      <label class="field">Avg pace (min/km)<input type="text" data-group="cardio" data-name="pace" maxlength="6" placeholder="5:12" value="${escapeHtml(pace)}"></label>
    </div>
  </section>`;
}

function renderActive() {
  const strength = workout.workoutType === "Strength";
  setView("active", `<div class="view">
    <header class="topbar">
      <button type="button" class="icon-btn" data-action="back-to-start" aria-label="Back to start">${icon("back")}</button>
      <div><h1>${escapeHtml(workout.plan?.name || `${workout.workoutType} workout`)}</h1>${draftPill()}</div>
      <button type="button" class="icon-btn" data-action="options" aria-label="Workout details">${icon("more")}</button>
    </header>
    ${isPast() ? `<div class="timer is-past"><strong>Past workout</strong><span>You'll add the duration at the end</span></div>` : `<div class="timer"><strong id="elapsed" role="timer">00:00</strong><span>Elapsed time</span></div>`}
    <button type="button" class="detail-pill" data-action="options">${icon("calendar")}<span>${formatDate(workout.date)} · ${workout.unit}</span><span>Edit</span></button>
    ${strength ? "" : cardioCard()}
    <div class="exercise-list">${workout.exercises.map(exerciseCard).join("") || (strength ? `<p class="empty">Add your first exercise to get going.</p>` : "")}</div>
    <div class="action-bar">
      <div id="rest" class="rest" hidden><div class="rest-ring" id="rest-ring"></div><div><small>Rest</small><strong id="rest-time"></strong></div>
        <button type="button" data-action="rest-add">+15s</button><button type="button" data-action="rest-skip">Skip</button></div>
      <div class="action-row"><button type="button" class="btn btn-outline" data-action="add-exercise">${icon("plus")}Exercise</button>
        <button type="button" class="btn btn-primary" data-action="finish">Finish</button></div>
    </div>
  </div>`);
  tick();
}

function tick() {
  if (!workout || workout.step !== "active" || document.body.dataset.view !== "active") return;
  const elapsed = document.querySelector("#elapsed");
  if (elapsed) elapsed.textContent = formatClock((Date.now() - workout.startedAt) / 1000);
  const panel = document.querySelector("#rest");
  if (!panel) return;
  const left = workout.rest ? Math.ceil((workout.rest.endsAt - Date.now()) / 1000) : 0;
  if (workout.rest && left <= 0) {
    const justEnded = Date.now() - workout.rest.endsAt < 5000;
    workout.rest = null;
    if (justEnded) {
      showToast("Rest over. Next set!");
      navigator.vibrate?.(200);
    }
  }
  panel.hidden = !workout.rest;
  if (!workout.rest) return;
  document.querySelector("#rest-time").textContent = formatClock(left);
  document.querySelector("#rest-ring").style.setProperty("--left", Math.min(1, left / workout.rest.total));
}

function findExercise(id) {
  return workout.exercises.find((exercise) => exercise.id === id);
}

function setExerciseValue(exercise, field, value) {
  const { max, decimals } = STEPPERS[field];
  let next = toNumber(value);
  if (next != null) next = Math.min(max, Math.max(0, decimals ? Math.round(next * 100) / 100 : Math.round(next)));
  if (field === "targetSets") next = Math.max(1, exercise.logged.length, next || 1);
  exercise[field] = next;
  saveDraft();
}

function saveSets(exercise, count) {
  for (let index = 0; index < count; index += 1) exercise.logged.push({ reps: exercise.reps, weight: exercise.weight, unit: workout.unit });
  exercise.targetSets = Math.max(exercise.targetSets, exercise.logged.length);
  const done = isDone(exercise);
  if (done) workout.openId = workout.exercises.find((item) => !isDone(item))?.id || exercise.id;
  workout.rest = exercise.rest && count === 1 && !isPast() && workout.exercises.some((item) => !isDone(item))
    ? { total: exercise.rest, endsAt: Date.now() + exercise.rest * 1000 } : null;
  saveDraft();
  renderActive();
  app.querySelector(`[data-action="save-set"]`)?.focus({ preventScroll: true });
  if (done && workout.openId !== exercise.id) app.querySelector(".is-open")?.scrollIntoView({ block: "nearest" });
  showToast(done ? `${exercise.name} complete` : `Set ${exercise.logged.length} of ${exercise.targetSets} saved`);
}

/* ---------- Finish and save ---------- */

function openFinish() {
  if (workout.workoutType === "Strength" && !workout.exercises.some((exercise) => exercise.logged.length)) {
    return showToast(workout.exercises.length ? "Save at least one set first" : "Add an exercise first");
  }
  if (Number.isNaN(parsePace(workout.cardio.pace))) {
    app.querySelector('[data-name="pace"]')?.focus();
    return showToast("Enter pace like 5:12");
  }
  if (!workout.finish.durationEdited) workout.finish.duration = isPast() ? "" : String(Math.min(999, timerMinutes(workout)));
  workout.step = "finish";
  workout.rest = null;
  saveDraft();
  renderFinish();
  window.scrollTo(0, 0);
}

function finishStats() {
  const logged = workout.exercises.filter((exercise) => exercise.logged.length);
  const sets = logged.reduce((sum, exercise) => sum + exercise.logged.length, 0);
  const volume = totalVolume(logged, workout.unit);
  const stats = [];
  if (workout.cardio.distance) stats.push([`${workout.cardio.distance} ${workout.cardio.distanceUnit}`, "Distance"]);
  if (logged.length) stats.push([logged.length, logged.length === 1 ? "Exercise" : "Exercises"], [sets, sets === 1 ? "Set" : "Sets"]);
  if (volume) stats.push([`${volume.toLocaleString()} ${workout.unit}`, "Volume"]);
  return stats;
}

const statsHtml = (stats) => stats.length ? `<div class="card stats">${stats.map(([value, label]) => `<div><strong>${escapeHtml(value)}</strong><span>${label}</span></div>`).join("")}</div>` : "";

function renderFinish() {
  const { duration, feeling, avgBpm, maxBpm, water } = workout.finish;
  const logged = workout.exercises.filter((exercise) => exercise.logged.length);
  const skipped = workout.exercises.length - logged.length;
  const strength = workout.workoutType === "Strength";
  const optional = (label, group, name, value, max, step, mode) => `<label class="field">${label}<input type="number" data-group="${group}" data-name="${name}" min="0" max="${max}" step="${step}" inputmode="${mode}" value="${escapeHtml(value)}"></label>`;
  setView("finish", `<form class="view" id="finish-form" novalidate>
    <header class="topbar"><button type="button" class="icon-btn" data-action="back-to-active" aria-label="Back to workout">${icon("back")}</button><div><h1>Workout summary</h1>${draftPill()}</div></header>
    <div id="finish-errors" class="error" role="alert" hidden></div>
    ${statsHtml(finishStats())}
    ${skipped ? `<p class="notice">${plural(skipped, "exercise")} with no saved sets won't be included.</p>` : ""}
    <section class="card field-grid">
      <label class="field">Date<input id="finish-date" type="date" max="${localDate()}" value="${workout.date}" required></label>
      <label class="field">Duration (mins)<input id="finish-duration" type="number" min="1" max="999" step="any" inputmode="numeric" value="${escapeHtml(duration)}" required></label>
    </section>
    <section class="card effort">
      <div class="effort-head"><label for="feeling">How hard did it feel?</label><output id="feeling-value" for="feeling">${feeling}</output></div>
      <input id="feeling" type="range" min="0" max="10" step="1" value="${feeling}">
      <div class="effort-scale" aria-hidden="true"><span>0<br>Super easy</span><span>5<br>Moderate</span><span>10<br>Super hard</span></div>
    </section>
    ${logged.length ? `<details class="card"><summary>${plural(logged.length, "exercise")}${icon("chevron")}</summary><ul class="details-body summary-list">${logged.map((exercise) => `<li><strong>${escapeHtml(exercise.name)}</strong><span>${exercise.logged.map((set) => escapeHtml(formatSet(set))).join(", ")}</span></li>`).join("")}</ul></details>` : ""}
    <details class="card" ${avgBpm || maxBpm || water ? "open" : ""}><summary>Add more details${icon("chevron")}</summary><div class="details-body field-grid">
      ${optional("Average BPM", "finish", "avgBpm", avgBpm, 300, 1, "numeric")}
      ${optional("Max BPM", "finish", "maxBpm", maxBpm, 300, 1, "numeric")}
      ${optional("Water (L)", "finish", "water", water, 99, "any", "decimal")}
      ${strength ? optional("Calories (kcal)", "cardio", "calories", workout.cardio.calories, 9999, "any", "numeric") : ""}
    </div></details>
    <button type="submit" class="btn btn-primary" id="save-workout">Save workout</button>
  </form>`);
}

function showErrors(messages) {
  const box = document.querySelector("#finish-errors");
  if (!box) return;
  box.hidden = false;
  box.innerHTML = `<strong>We couldn't save this yet:</strong><ul>${messages.map((message) => `<li>${escapeHtml(message)}</li>`).join("")}</ul>`;
  box.scrollIntoView({ block: "center" });
}

function buildPayload() {
  const { finish, cardio } = workout;
  const rows = buildExerciseRows(workout.exercises);
  const distance = toNumber(cardio.distance);
  const strength = workout.workoutType === "Strength";
  return {
    submission_id: workout.submissionId,
    session_date: workout.date,
    duration_value: toNumber(finish.duration),
    duration_unit: "mins",
    workout_type: workout.workoutType,
    feeling_score: Number(finish.feeling),
    avg_bpm: toNumber(finish.avgBpm),
    max_bpm: toNumber(finish.maxBpm),
    water_intake_l: toNumber(finish.water),
    distance_value: strength ? null : distance,
    distance_unit: strength || distance == null ? null : cardio.distanceUnit,
    calories_burned: toNumber(cardio.calories),
    avg_pace: strength ? null : parsePace(cardio.pace),
    exercises: rows.length ? rows : [{ exercise_name: `${workout.workoutType} session` }],
    ...(workout.plan ? { plan_id: workout.plan.planId, plan_session_index: workout.plan.sessionIndex } : {})
  };
}

async function saveWorkout(form) {
  if (saving) return;
  const invalid = [...form.querySelectorAll("input")].filter((input) => {
    const bad = !input.validity.valid;
    input.toggleAttribute("aria-invalid", bad);
    if (bad) {
      input.setAttribute("aria-invalid", "true");
      const details = input.closest("details");
      if (details) details.open = true;
    }
    return bad;
  });
  if (invalid.length) return showErrors(invalid.map((input) => `${input.labels[0].textContent.trim()}: ${input.validationMessage}`));

  saving = true;
  const button = document.querySelector("#save-workout");
  // Lock the page so nothing can change between sending and saving.
  app.inert = true;
  button.textContent = "Saving…";
  try {
    const response = await authenticatedFetch("/api/workouts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildPayload())
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) return showErrors(data.errors || [data.error || "Something went wrong. Please try again."]);
    renderSaved(data.completion?.summary);
  } catch (error) {
    console.error("Error saving workout:", error);
    showErrors(["We couldn't reach LiftMetrics. Your workout is still saved on this device, so try again when you're back online."]);
  } finally {
    saving = false;
    app.inert = false;
    if (button.isConnected) button.textContent = "Save workout";
  }
}

function renderSaved(completion) {
  const stats = [[`${workout.finish.duration} min`, "Duration"], ...finishStats()].slice(0, 4);
  clearDraft();
  setView("saved", `<div class="view saved">
    <div class="saved-mark">${icon("check")}</div>
    <h1 tabindex="-1">Workout saved!</h1>
    <p class="muted">${escapeHtml(completion || "Nice work. That's one more in the bank.")}</p>
    ${statsHtml(stats)}
    <a class="btn btn-primary" href="history.html">View workout history</a>
    <a class="btn btn-text" href="index.html">Back to home</a>
  </div>`);
  app.querySelector("h1").focus();
  window.scrollTo(0, 0);
}

/* ---------- Sheets ---------- */

function resultButton(exercise, index) {
  const details = [exercise.bodyPart, exercise.target, exercise.equipment].filter(Boolean).join(" · ") || exercise.detail || "";
  return `<button type="button" data-action="pick-exercise" data-index="${index}"><strong>${escapeHtml(exercise.name)}</strong>${details ? `<small>${escapeHtml(details)}</small>` : ""}</button>`;
}

function renderDefaultExercises() {
  const recent = recentExercises(history).slice(0, 6).map((exercise) => ({ name: exercise.name, id: exercise.externalId, detail: `Last time: ${formatSet(exercise)}` }));
  const common = COMMON_EXERCISES.filter((name) => !recent.some((item) => sameName(item.name, name))).map((name) => ({ name, id: "" }));
  searchMatches = [...recent, ...common];
  exerciseResults.innerHTML = `${recent.length ? `<h3>Recent exercises</h3>${recent.map(resultButton).join("")}` : ""}<h3>Common exercises</h3>${common.map((exercise, index) => resultButton(exercise, index + recent.length)).join("")}`;
}

function renderMatches(matches, query) {
  const unique = matches.filter((exercise, index) => matches.findIndex((item) => sameName(item.name, exercise.name)) === index);
  const custom = unique.some((exercise) => sameName(exercise.name, query)) ? [] : [{ name: query, id: "" }];
  searchMatches = [...unique, ...custom];
  exerciseResults.innerHTML = unique.map(resultButton).join("") + (custom.length ? `<button type="button" class="custom" data-action="pick-exercise" data-index="${unique.length}">Add “${escapeHtml(query)}” as a custom exercise</button>` : "");
}

async function searchExercises(query) {
  const needle = query.toLowerCase();
  const local = [...recentExercises(history).map((exercise) => ({ name: exercise.name, id: exercise.externalId })), ...COMMON_EXERCISES.map((name) => ({ name, id: "" }))]
    .filter((exercise) => exercise.name.toLowerCase().includes(needle));
  renderMatches(local, query);
  if (query.length < 2) return;
  try {
    const response = await authenticatedFetch(`/api/exercises?q=${encodeURIComponent(query)}`);
    if (!response.ok) return;
    const { exercises = [] } = await response.json();
    if (exerciseSearch.value.trim() === query) renderMatches([...local, ...exercises], query);
  } catch { /* Local matches and custom exercises still work offline. */ }
}

function openExerciseSheet() {
  exerciseSearch.value = "";
  renderDefaultExercises();
  exerciseSheet.showModal();
}

function addExercise(match) {
  const exercise = makeExercise({ name: match.name.slice(0, 100), externalId: match.id }, workout.unit);
  workout.exercises.push(exercise);
  workout.openId = exercise.id;
  saveDraft();
  exerciseSheet.close();
  renderActive();
  app.querySelector(".is-open")?.scrollIntoView({ block: "center" });
}

function openOptions() {
  const date = document.querySelector("#options-date");
  date.max = localDate();
  date.value = workout.date;
  optionsSheet.querySelector(`[name="unit"][value="${workout.unit}"]`).checked = true;
  optionsSheet.showModal();
}

function changeUnit(unit) {
  // Saved sets keep the unit they were logged in; only upcoming sets are converted.
  workout.exercises.forEach((exercise) => { exercise.weight = convertWeight(exercise.weight, workout.unit, unit); });
  workout.unit = unit;
  localStorage.setItem(UNIT_KEY, unit);
  saveDraft();
}

function changeDate(value) {
  if (!value || value > localDate()) return false;
  workout.date = value;
  if (isPast()) workout.rest = null;
  saveDraft();
  return true;
}

/* ---------- Events ---------- */

const actions = {
  start: startWorkout,
  login: () => login(),
  reload: () => window.location.reload(),
  "back-to-start": () => { startChoice = "resume"; renderStart(); },
  "back-to-active": () => { workout.step = "active"; saveDraft(); renderActive(); },
  options: openOptions,
  "add-exercise": openExerciseSheet,
  finish: openFinish,
  "close-sheet": (button) => button.closest("dialog").close(),
  "pick-exercise": (button) => addExercise(searchMatches[Number(button.dataset.index)]),
  toggle: ({ dataset }) => {
    workout.openId = workout.openId === dataset.id ? null : dataset.id;
    saveDraft();
    renderActive();
    app.querySelector(`[data-action="toggle"][data-id="${dataset.id}"]`).focus({ preventScroll: true });
  },
  step: ({ dataset }) => {
    const exercise = findExercise(dataset.id);
    const step = STEPPERS[dataset.field].step(workout.unit) * Number(dataset.direction);
    setExerciseValue(exercise, dataset.field, (exercise[dataset.field] || 0) + step);
    if (dataset.field === "targetSets") {
      renderActive();
      app.querySelector(`[data-action="step"][data-field="targetSets"][data-direction="${dataset.direction}"]`).focus({ preventScroll: true });
    } else document.getElementById(`${dataset.field}-${dataset.id}`).value = exercise[dataset.field] ?? "";
  },
  "save-set": ({ dataset }) => saveSets(findExercise(dataset.id), 1),
  "save-all": ({ dataset }) => { const exercise = findExercise(dataset.id); saveSets(exercise, exercise.targetSets - exercise.logged.length); },
  "remove-set": ({ dataset }) => { findExercise(dataset.id).logged.splice(Number(dataset.index), 1); saveDraft(); renderActive(); },
  "remove-exercise": ({ dataset }) => {
    const exercise = findExercise(dataset.id);
    if (exercise.logged.length && !window.confirm(`Remove ${exercise.name} and its saved sets?`)) return;
    workout.exercises = workout.exercises.filter((item) => item !== exercise);
    workout.openId = workout.exercises.find((item) => !isDone(item))?.id || null;
    saveDraft();
    renderActive();
  },
  "rest-add": () => { workout.rest.endsAt += 15_000; workout.rest.total += 15; saveDraft(); tick(); },
  "rest-skip": () => { workout.rest = null; saveDraft(); tick(); },
  discard: () => {
    if (!window.confirm("Discard this workout? This cannot be undone.")) return;
    optionsSheet.close();
    clearDraft();
    startChoice = null;
    renderStart();
  }
};

document.addEventListener("click", (event) => {
  if (event.target.matches("dialog")) return event.target.close(); // Tapped the backdrop.
  const button = event.target.closest("[data-action]");
  if (button) actions[button.dataset.action]?.(button);
});

app.addEventListener("input", ({ target }) => {
  if (target.dataset.id) {
    // Leave what is being typed alone; "change" tidies the displayed value.
    if (target.dataset.field !== "targetSets") setExerciseValue(findExercise(target.dataset.id), target.dataset.field, target.value);
  } else if (target.dataset.group) {
    workout[target.dataset.group][target.dataset.name] = target.value;
    saveDraft();
  } else if (target.id === "finish-duration") {
    workout.finish.duration = target.value;
    workout.finish.durationEdited = target.value !== "";
    saveDraft();
  } else if (target.id === "feeling") {
    workout.finish.feeling = target.value;
    document.querySelector("#feeling-value").value = target.value;
    saveDraft();
  }
});

app.addEventListener("change", ({ target }) => {
  if (target.dataset.id) {
    const exercise = findExercise(target.dataset.id);
    setExerciseValue(exercise, target.dataset.field, target.value);
    target.value = exercise[target.dataset.field] ?? "";
    if (target.dataset.field === "targetSets") {
      const track = app.querySelector(".is-open .progress");
      track.querySelector("span").textContent = `${exercise.logged.length} / ${exercise.targetSets} sets completed`;
      track.querySelector("i").style.width = `${(exercise.logged.length / exercise.targetSets) * 100}%`;
    }
  } else if (target.name === "start") {
    selectStart(target.value);
    renderStart();
    app.querySelector(`[name="start"][value="${startChoice}"]`).focus({ preventScroll: true });
  } else if (target.name === "type") startType = target.value;
  else if (target.name === "distance-unit") { workout.cardio.distanceUnit = target.value; saveDraft(); }
  else if (target.id === "finish-date" && changeDate(target.value) && isPast() && !workout.finish.durationEdited) {
    // The timer says nothing about a past workout, so ask for the duration.
    workout.finish.duration = "";
    document.querySelector("#finish-duration").value = "";
    saveDraft();
  }
});

app.addEventListener("submit", (event) => {
  event.preventDefault();
  if (event.target.id === "finish-form") saveWorkout(event.target);
});

optionsSheet.addEventListener("change", ({ target }) => {
  if (target.name === "unit") changeUnit(target.value);
  else if (target.id === "options-date" && !changeDate(target.value)) target.value = workout.date;
});
optionsSheet.addEventListener("close", () => { if (workout) renderActive(); });

exerciseSearch.addEventListener("input", () => {
  window.clearTimeout(searchTimer);
  const query = exerciseSearch.value.trim();
  if (!query) return renderDefaultExercises();
  searchTimer = window.setTimeout(() => searchExercises(query), 350);
});

/* ---------- Loading ---------- */

function takePendingPlan() {
  try {
    const pending = JSON.parse(sessionStorage.getItem(PENDING_PLAN_KEY) || "null");
    sessionStorage.removeItem(PENDING_PLAN_KEY);
    return pending?.session?.exercises ? pending : null;
  } catch {
    return null;
  }
}

async function fetchJson(url) {
  try {
    const response = await authenticatedFetch(url);
    return response.ok ? await response.json() : null;
  } catch {
    return null; // The page still works without a plan or history to prefill from.
  }
}

async function initialise() {
  let user;
  try {
    user = await getAuthenticatedUser();
  } catch (error) {
    console.error("Could not check login:", error);
    return setView("message", `<div class="view"><h1>Can't connect</h1><p class="muted">Check your connection and try again. Any workout in progress is still saved on this device.</p><button type="button" class="btn btn-primary" data-action="reload">Try again</button></div>`);
  }
  if (!user?.sub) {
    return setView("message", `<div class="view"><h1>Log in to log a workout</h1><p class="muted">Your workouts are saved to your LiftMetrics account.</p><button type="button" class="btn btn-primary" data-action="login">Log in</button></div>`);
  }

  draftKey = `liftmetrics:active-workout:${user.sub}`;
  const [planData, historyData] = await Promise.all([fetchJson("/api/plans/latest"), fetchJson("/api/workouts?limit=25")]);
  history = historyData?.workouts || [];
  const next = pickPlanSession(planData?.plan);
  if (next) planOption = { ...next, planId: planData.plan_id, sessionIndex: next.index };

  const draft = readDraft();
  const pending = takePendingPlan();
  if (pending) {
    if (!draft) {
      workout = planWorkout(pending, inferPlanWorkoutType(pending.session));
      saveDraft();
      return renderActive();
    }
    // Offer the chosen session, but never overwrite a workout in progress without asking.
    planOption = { ...pending, isToday: false, isScheduled: false };
    startChoice = "resume";
    return renderStart();
  }
  if (draft && Date.now() - draft.lastActivityAt < RESUME_WINDOW_MS) {
    workout = draft;
    return renderWorkout();
  }
  renderStart();
}

window.setInterval(tick, 500);
window.addEventListener("load", initialise);
