export const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export function getIstDateParts(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;

  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  return {
    year: ist.getUTCFullYear(),
    month: ist.getUTCMonth(),
    day: ist.getUTCDate(),
  };
}

export function getIstDayBounds(value = new Date()) {
  const parts =
    typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
      ? (() => {
          const [year, month, day] = value.split("-").map(Number);
          return { year, month: month - 1, day };
        })()
      : getIstDateParts(value);

  if (!parts) return null;

  const istMidnightUtc = Date.UTC(parts.year, parts.month, parts.day, 0, 0, 0, 0);
  return {
    start: new Date(istMidnightUtc - IST_OFFSET_MS),
    end: new Date(istMidnightUtc + 24 * 60 * 60 * 1000 - 1 - IST_OFFSET_MS),
  };
}

export function parseIstStartDate(value, fallbackToNow = false) {
  if (!value) return fallbackToNow ? getIstDayBounds(new Date()).start : null;
  return getIstDayBounds(value)?.start || null;
}

export function parseIstEndDate(value, fallbackToNow = false) {
  if (!value) return fallbackToNow ? getIstDayBounds(new Date()).end : null;
  return getIstDayBounds(value)?.end || null;
}

export function getIstMinutesOfDay(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  return ist.getUTCHours() * 60 + ist.getUTCMinutes();
}
