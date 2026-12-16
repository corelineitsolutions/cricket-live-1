import { AD_PLACEMENTS, type Ad, type AdPayload, type AdPlacement } from './types';

/** Mirrors the backend CreateAdDto rules so most mistakes are caught before submitting. */
export const AD_LIMITS = {
  titleMax: 191,
  urlMax: 512,
  priorityMin: 0,
  priorityMax: 10_000,
  displaySecondsMin: 1,
  displaySecondsMax: 86_400,
} as const;

/** Units for the rotate-every control (stored as displaySeconds). */
export const AD_ROTATE_UNITS = [
  { value: 'seconds', label: 'Seconds', seconds: 1 },
  { value: 'minutes', label: 'Minutes', seconds: 60 },
] as const;

export type AdRotateUnit = (typeof AD_ROTATE_UNITS)[number]['value'];

export const AD_ROTATE_QUICK = [
  { amount: 10, unit: 'seconds' as const, label: '10 sec' },
  { amount: 30, unit: 'seconds' as const, label: '30 sec' },
  { amount: 1, unit: 'minutes' as const, label: '1 min' },
  { amount: 5, unit: 'minutes' as const, label: '5 min' },
] as const;

export type AdImageMode = 'upload' | 'url';

export interface AdFormValues {
  title: string;
  imageUrl: string;
  clickUrl: string;
  /** One or more placements (create makes one ad row per selection). */
  placements: AdPlacement[];
  priority: string;
  isActive: boolean;
  /** How long this slide shows before the next ad (number + unit → displaySeconds). */
  rotateAmount: string;
  rotateUnit: AdRotateUnit;
  /** Campaign window: `datetime-local` in the browser's time zone, or ''. */
  startAt: string;
  endAt: string;
  imageMode: AdImageMode;
}

export type AdFormErrors = Partial<Record<keyof AdFormValues, string>>;

export const EMPTY_AD_FORM: AdFormValues = {
  title: '',
  imageUrl: '',
  clickUrl: '',
  placements: ['HOME'],
  priority: '0',
  isActive: true,
  rotateAmount: '10',
  rotateUnit: 'seconds',
  startAt: '',
  endAt: '',
  imageMode: 'upload',
};

const pad = (value: number) => String(value).padStart(2, '0');

/** ISO -> `YYYY-MM-DDTHH:mm:ss` in local time. */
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

export function rotateUnitSeconds(unit: AdRotateUnit): number {
  return AD_ROTATE_UNITS.find((row) => row.value === unit)?.seconds ?? 1;
}

export function parsePositiveInt(raw: string, min: number, max: number): number | null {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

export function toDisplaySeconds(amount: string, unit: AdRotateUnit): number | null {
  const n = parsePositiveInt(amount, 1, AD_LIMITS.displaySecondsMax);
  if (n == null) return null;
  const seconds = n * rotateUnitSeconds(unit);
  if (seconds < AD_LIMITS.displaySecondsMin || seconds > AD_LIMITS.displaySecondsMax) return null;
  return seconds;
}

/** Prefer seconds when under 60; otherwise whole minutes when exact. */
export function fromDisplaySeconds(seconds: number): { amount: string; unit: AdRotateUnit } {
  if (seconds >= 60 && seconds % 60 === 0) {
    return { amount: String(seconds / 60), unit: 'minutes' };
  }
  return { amount: String(Math.max(1, seconds)), unit: 'seconds' };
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

  if (values.placements.length === 0) {
    errors.placements = 'Choose at least one placement.';
  } else if (values.placements.some((p) => !AD_PLACEMENTS.includes(p))) {
    errors.placements = 'Choose a valid placement.';
  }

  const priority = Number(values.priority);
  if (values.priority.trim() === '' || !Number.isInteger(priority)) {
    errors.priority = 'Priority must be a whole number.';
  } else if (priority < AD_LIMITS.priorityMin || priority > AD_LIMITS.priorityMax) {
    errors.priority = `Priority must be between ${AD_LIMITS.priorityMin} and ${AD_LIMITS.priorityMax}.`;
  }

  if (toDisplaySeconds(values.rotateAmount, values.rotateUnit) == null) {
    errors.rotateAmount = `Enter 1–${AD_LIMITS.displaySecondsMax} seconds (or minutes that stay in that range).`;
  }

  const startAt = fromLocalInput(values.startAt);
  const endAt = fromLocalInput(values.endAt);
  if (values.startAt && !startAt) {
    errors.startAt = 'Invalid date.';
  }
  if (values.endAt && !endAt) {
    errors.endAt = 'Invalid date.';
  }
  if (startAt && endAt && Date.parse(endAt) < Date.parse(startAt)) {
    errors.endAt = 'End must be after the start.';
  }
  return errors;
}

export type AdCreatePayload = Omit<AdPayload, 'placement'> & {
  placement?: AdPlacement;
  placements: AdPlacement[];
};

export function toAdPayload(values: AdFormValues): AdCreatePayload {
  const displaySeconds = toDisplaySeconds(values.rotateAmount, values.rotateUnit) ?? 10;
  const placements = [...new Set(values.placements)];
  return {
    title: values.title.trim(),
    imageUrl: values.imageUrl.trim(),
    clickUrl: values.clickUrl.trim(),
    // Keep single placement for edit / single-select create; also send placements for multi-create.
    placement: placements[0],
    placements,
    priority: Number(values.priority),
    displaySeconds,
    isActive: values.isActive,
    startAt: fromLocalInput(values.startAt),
    endAt: fromLocalInput(values.endAt),
  };
}

export function fromAd(ad: Ad): AdFormValues {
  const rotate = fromDisplaySeconds(ad.displaySeconds ?? 10);
  return {
    title: ad.title,
    imageUrl: ad.imageUrl,
    clickUrl: ad.clickUrl,
    placements: [ad.placement],
    priority: String(ad.priority),
    isActive: ad.isActive,
    rotateAmount: rotate.amount,
    rotateUnit: rotate.unit,
    startAt: toLocalInput(ad.startAt),
    endAt: toLocalInput(ad.endAt),
    imageMode: 'url',
  };
}

export function togglePlacement(selected: AdPlacement[], placement: AdPlacement): AdPlacement[] {
  return selected.includes(placement) ? selected.filter((p) => p !== placement) : [...selected, placement];
}

export function newAdForm(): AdFormValues {
  return { ...EMPTY_AD_FORM };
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
