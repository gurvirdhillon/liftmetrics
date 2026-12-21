import test from "node:test";
import assert from "node:assert/strict";
import { buildExerciseRows, convertWeight, inferPlanWorkoutType, parsePace, parsePrescription, parseRest, pickPlanSession, recentExercises, summariseWorkoutExercises, timerMinutes } from "../src/workout-session.js";
import { validateWorkout } from "../server/workout-validation.js";

test("reads sets and reps from a prescription, without treating time as reps", () => {
  assert.deepEqual(parsePrescription("4 x 5"), { sets: 4, reps: 5 });
  assert.deepEqual(parsePrescription("4 x 8-12"), { sets: 4, reps: 8 });
  assert.deepEqual(parsePrescription("3 x 30 sec"), { sets: 3, reps: null });
  assert.deepEqual(parsePrescription("8 x 1 min"), { sets: 8, reps: null });
  assert.deepEqual(parsePrescription("15 mins"), { sets: 1, reps: null });
});

test("reads rest periods in seconds or minutes", () => {
  assert.equal(parseRest("90 sec"), 90);
  assert.equal(parseRest("1 min easy between"), 60);
  assert.equal(parseRest("Moderate"), null);
});

test("stores pace as decimal minutes", () => {
  assert.equal(parsePace("5:12"), 5.2);
  assert.equal(parsePace("5.2"), 5.2);
  assert.equal(parsePace(""), null);
  assert.ok(Number.isNaN(parsePace("fast")));
});

test("picks today's session, or the next one on an unscheduled day", () => {
  const plan = { sessions: [{ day: "Mon", name: "A" }, { day: "Wednesday", name: "B" }, { day: "Fri", name: "C" }] };
  assert.deepEqual([pickPlanSession(plan, new Date(2026, 11, 23)).index, pickPlanSession(plan, new Date(2026, 11, 23)).isToday], [1, true]);
  assert.deepEqual([pickPlanSession(plan, new Date(2026, 11, 24)).index, pickPlanSession(plan, new Date(2026, 11, 24)).isToday], [2, false]);
  assert.equal(pickPlanSession(plan, new Date(2026, 11, 26)).index, 0);
  assert.equal(pickPlanSession({ sessions: [{ day: "Unscheduled", name: "X" }] }).isScheduled, false);
  assert.equal(pickPlanSession(null), null);
});

test("infers a workout type from generated plan sessions", () => {
  assert.equal(inferPlanWorkoutType({ name: "Steady cardio" }), "Cardio");
  assert.equal(inferPlanWorkoutType({ name: "Mobility recovery" }), "Mobility");
  assert.equal(inferPlanWorkoutType({ name: "Mobility and full body" }), "Strength");
});

test("groups identical sets and keeps weight changes in rows the API accepts", () => {
  const exercises = buildExerciseRows([
    { name: "Bench Press", externalId: "", logged: [{ reps: 8, weight: 60, unit: "kg" }, { reps: 8, weight: 65, unit: "kg" }, { reps: 8, weight: 65, unit: "kg" }] },
    { name: "Plank", logged: [{ reps: null, weight: 0, unit: "kg" }] },
    { name: "Squat", logged: [] }
  ]);
  assert.deepEqual(exercises.map((row) => [row.exercise_name, row.sets, row.reps, row.weight_value]), [["Bench Press", 1, 8, 60], ["Bench Press", 2, 8, 65], ["Plank", 1, null, null]]);
  assert.deepEqual(validateWorkout({ user_id: "u", submission_id: "550e8400-e29b-41d4-a716-446655440000", session_date: "2026-12-21", workout_type: "Strength", duration_value: 45, feeling_score: 5, exercises }), []);
});

test("merges split rows back into one exercise when repeating a workout", () => {
  const workout = { workout_type: "Strength", exercises: [{ entry_id: 2, exercise_name: "Bench Press", sets: 2, reps: 6, weight_value: 65, weight_unit: "kg" }, { entry_id: 1, exercise_name: "Bench Press", sets: 1, reps: 8, weight_value: 60, weight_unit: "kg" }] };
  assert.deepEqual(summariseWorkoutExercises(workout), [{ name: "Bench Press", externalId: "", sets: 3, reps: 6, weight: 65, unit: "kg" }]);
  assert.equal(recentExercises([{ workout_type: "Cardio", exercises: [{ exercise_name: "Cardio session" }] }, workout]).length, 1);
});

test("converts weights and ignores idle time", () => {
  assert.equal(convertWeight(60, "kg", "lbs"), 132.5);
  assert.equal(convertWeight(null, "kg", "lbs"), null);
  const minute = 60_000;
  assert.equal(timerMinutes({ startedAt: 0, lastActivityAt: 40 * minute }, 45 * minute), 45);
  assert.equal(timerMinutes({ startedAt: 0, lastActivityAt: 40 * minute }, 600 * minute), 40);
});
