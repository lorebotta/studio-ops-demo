const ACTIVITY_DEFAULTS = Object.freeze({
  prepost: Object.freeze({ capacity: 9, durationMinutes: 60 }),
  counseling: Object.freeze({
    capacity: 1,
    durationMinutes: 60,
  }),
  matwork: Object.freeze({
    capacity: 9,
    durationMinutes: 60,
  }),
  reformer: Object.freeze({
    capacity: 2,
    durationMinutes: 60,
  }),
});

const MIN_CUSTOM_DURATION_MINUTES = 15;
const MAX_CUSTOM_DURATION_MINUTES = 360;
const MIN_CUSTOM_CAPACITY = 1;
const MAX_CUSTOM_CAPACITY = 30;

function activityDefaults(service) {
  return ACTIVITY_DEFAULTS[String(service || "").trim()] || null;
}

function timeToMinutes(value) {
  const match = String(value || "")
    .trim()
    .match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function endTimeFromDuration(startTime, durationMinutes) {
  const startMinutes = timeToMinutes(startTime);
  const duration = Number(durationMinutes);
  if (
    startMinutes === null ||
    !Number.isInteger(duration) ||
    duration < 1 ||
    startMinutes + duration >= 24 * 60
  ) {
    return null;
  }

  const endMinutes = startMinutes + duration;
  const hours = String(Math.floor(endMinutes / 60)).padStart(2, "0");
  const minutes = String(endMinutes % 60).padStart(2, "0");
  return `${hours}:${minutes}`;
}

function durationBetweenTimes(startTime, endTime) {
  const startMinutes = timeToMinutes(startTime);
  const endMinutes = timeToMinutes(endTime);
  if (
    startMinutes === null ||
    endMinutes === null ||
    endMinutes <= startMinutes
  ) {
    return null;
  }
  return endMinutes - startMinutes;
}

module.exports = {
  ACTIVITY_DEFAULTS,
  MIN_CUSTOM_DURATION_MINUTES,
  MAX_CUSTOM_DURATION_MINUTES,
  MIN_CUSTOM_CAPACITY,
  MAX_CUSTOM_CAPACITY,
  activityDefaults,
  timeToMinutes,
  endTimeFromDuration,
  durationBetweenTimes,
};
