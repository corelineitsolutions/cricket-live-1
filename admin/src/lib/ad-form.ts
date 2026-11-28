import { AD_PLACEMENTS, type Ad, type AdPayload, type AdPlacement } from './types';

/** Mirrors the backend CreateAdDto rules so most mistakes are caught before submitting. */
export const AD_LIMITS = { titleMax: 191, urlMax: 512, priorityMin: 0, priorityMax: 10_000 } as const;

export const AD_DURATION_UNITS = [
  { value: 'seconds', label: 'Seconds', ms: 1_000 },
  { value: 'minutes', label: 'Minutes', ms: 60_000 },
  { value: 'hours', label: 'Hours', ms: 3_600_000 },
  { value: 'days', label: 'Days', ms: 86_400_000 },
] as const;

export type AdDurationUnit = (typeof AD_DURATION_UNITS)[number]['value'];

/** Quick picks shown as chips; still editable via number + unit. */
export const AD_DURATION_QUICK = [
  { amount: 30, unit: 'seconds' as const, label: '30 sec' },
  { amount: 1, unit: 'minutes' as const, label: '1 min' },
  { amount: 5, unit: 'minutes' as const, label: '5 min' },
  { amount: 1, unit: 'hours' as const, label: '1 hour' },
  { amount: 3, unit: 'hours' as const, label: '3 hours' },
  { amount: 1, unit: 'days' as const, label: '1 day' },
] as const;

export type AdScheduleMode = 'duration' | 'custom';
export type AdImageMode = 'upload' | 'url';

export interface AdFormValues {
  title: string;
  imageUrl: string;
  clickUrl: string;
  placement: AdPlacement;
  priority: string;
  isActive: boolean;
  /** `datetime-local` value in the browser's time zone, or ''. */
  startAt: string;
  endAt: string;
  /** How the image is provided in the UI (not sent to the API). */
  imageMode: AdImageMode;
  /** Duration vs free-form start/end (not sent to the API). */
  scheduleMode: AdScheduleMode;
  /** Positive whole number when scheduleMode is duration. */
  durationAmount: string;
  durationUnit: AdDurationUnit;
}

export type AdFormErrors = Partial<Record<keyof AdFormValues, string>>;

export const EMPTY_AD_FORM: AdFormValues = {
  title: '',
  imageUrl: '',
  clickUrl: '',
  placement: 'HOME',
  priority: '0',
  isActive: true,
  startAt: '',
  endAt: '',
  imageMode: 'upload',
  scheduleMode: 'custom',
  durationAmount: '3',
  durationUnit: 'hours',
};

const pad = (value: number) => String(value).padStart(2, '0');

/** ISO -> `YYYY-MM-DDTHH:mm:ss` in local time, for `<input type="datetime-local" step="1">`. */
export function toLocalInput(iso: string | null): string {
  if (!iso) {
    return '';
  }
  const date = new Date(iso);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** `datetime-local` value (local time) -> ISO in UTC, or null when empty/invalid. */
export function fromLocalInput(value: string): string | null {
  if (!value) {
    return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && Boolean(url.hostname);
  } catch {
    return false;
  }
}

export function durationUnitMs(unit: AdDurationUnit): number {
  return AD_DURATION_UNITS.find((row) => row.value === unit)?.ms ?? 3_600_000;
}

export function parseDurationAmount(raw: string): number | null {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return null;
  if (n > 1_000_000) return null;
  return n;
}

/** Apply amount + unit: start = now, end = now + duration. */
export function applyDuration(
  amount: number,
  unit: AdDurationUnit,
  now = new Date(),
): Pick<AdFormValues, 'startAt' | 'endAt' | 'scheduleMode' | 'durationAmount' | 'durationUnit'> {
  const start = new Date(now);
  const end = new Date(now.getTime() + amount * durationUnitMs(unit));
  return {
    scheduleMode: 'duration',
    durationAmount: String(amount),
    durationUnit: unit,
    startAt: toLocalInput(start.toISOString()),
    endAt: toLocalInput(end.toISOString()),
  };
}

/** Recompute start/end from the current amount + unit (keeps scheduleMode=duration). */
export function refreshDurationSchedule(
  values: Pick<AdFormValues, 'durationAmount' | 'durationUnit'>,
  now = new Date(),
): Pick<AdFormValues, 'startAt' | 'endAt'> | null {
  const amount = parseDurationAmount(values.durationAmount);
  if (amount == null) return null;
  const applied = applyDuration(amount, values.durationUnit, now);
  return { startAt: applied.startAt, endAt: applied.endAt };
}

export function durationHint(amount: string, unit: AdDurationUnit): string {
  const n = parseDurationAmount(amount);
  if (n == null) return 'Enter a positive whole number.';
  const label = AD_DURATION_UNITS.find((row) => row.value === unit)?.label.toLowerCase() ?? unit;
  const singular =
    unit === 'seconds' ? 'second' : unit === 'minutes' ? 'minute' : unit === 'hours' ? 'hour' : 'day';
  const unitLabel = n === 1 ? singular : label;
  return `Starts now and ends after ${n} ${unitLabel} (you can still tweak the times below).`;
}

export function validateAdForm(values: AdFormValues): AdFormErrors {
  const errors: AdFormErrors = {};
  const title = values.title.trim();
  if (!title) {
    errors.title = 'Title is required.';
  } else if (title.length > AD_LIMITS.titleMax) {
    errors.title = `Title must be at most ${AD_LIMITS.titleMax} characters.`;
  }

  for (const field of ['imageUrl', 'clickUrl'] as const) {
    const value = values[field].trim();
    if (!value) {
      errors[field] = field === 'imageUrl' ? 'Upload an image or paste an image URL.' : 'URL is required.';
    } else if (!isHttpUrl(value)) {
      errors[field] = 'Enter a full http:// or https:// URL.';
    } else if (value.length > AD_LIMITS.urlMax) {
      errors[field] = `URL must be at most ${AD_LIMITS.urlMax} characters.`;
    }
  }

  if (!AD_PLACEMENTS.includes(values.placement)) {
    errors.placement = 'Choose a placement.';
  }

  const priority = Number(values.priority);
  if (values.priority.trim() === '' || !Number.isInteger(priority)) {
    errors.priority = 'Priority must be a whole number.';
  } else if (priority < AD_LIMITS.priorityMin || priority > AD_LIMITS.priorityMax) {
    errors.priority = `Priority must be between ${AD_LIMITS.priorityMin} and ${AD_LIMITS.priorityMax}.`;
  }

  if (values.scheduleMode === 'duration') {
    const amount = parseDurationAmount(values.durationAmount);
    if (amount == null) {
      errors.durationAmount = 'Enter a whole number of at least 1.';
    }
    if (!AD_DURATION_UNITS.some((row) => row.value === values.durationUnit)) {
      errors.durationUnit = 'Choose seconds, minutes, hours or days.';
    }
  }

  const startAt = fromLocalInput(values.startAt);
  const endAt = fromLocalInput(values.endAt);
  if (values.startAt && !startAt) {
    errors.startAt = 'Invalid date.';
  }
  if (values.endAt && !endAt) {
    errors.endAt = 'Invalid date.';
  }
  if (values.scheduleMode === 'duration' && !values.endAt) {
    errors.endAt = 'Choose how long this ad should run.';
  }
  if (startAt && endAt && Date.parse(endAt) < Date.parse(startAt)) {
    errors.endAt = 'End must be after the start.';
  }
  return errors;
}

export function toAdPayload(values: AdFormValues): AdPayload {
  return {
    title: values.title.trim(),
    imageUrl: values.imageUrl.trim(),
    clickUrl: values.clickUrl.trim(),
    placement: values.placement,
    priority: Number(values.priority),
    isActive: values.isActive,
    startAt: fromLocalInput(values.startAt),
    endAt: fromLocalInput(values.endAt),
  };
}

export function fromAd(ad: Ad): AdFormValues {
  return {
    title: ad.title,
    imageUrl: ad.imageUrl,
    clickUrl: ad.clickUrl,
    placement: ad.placement,
    priority: String(ad.priority),
    isActive: ad.isActive,
    startAt: toLocalInput(ad.startAt),
    endAt: toLocalInput(ad.endAt),
    imageMode: 'url',
    scheduleMode: 'custom',
    durationAmount: '3',
    durationUnit: 'hours',
  };
}

export function newAdForm(now = new Date()): AdFormValues {
  return {
    ...EMPTY_AD_FORM,
    ...applyDuration(3, 'hours', now),
  };
}

export type AdState = 'visible' | 'scheduled' | 'expired' | 'inactive';

export function adState(ad: Pick<Ad, 'isActive' | 'startAt' | 'endAt'>, now = Date.now()): AdState {
  if (!ad.isActive) {
    return 'inactive';
  }
  if (ad.endAt && Date.parse(ad.endAt) < now) {
    return 'expired';
  }
  if (ad.startAt && Date.parse(ad.startAt) > now) {
    return 'scheduled';
  }
  return 'visible';
}
