import { describe, expect, it } from 'vitest';
import {
  adState,
  applyDuration,
  durationHint,
  EMPTY_AD_FORM,
  fromAd,
  fromLocalInput,
  isHttpUrl,
  newAdForm,
  parseDurationAmount,
  toAdPayload,
  toLocalInput,
  validateAdForm,
  type AdFormValues,
} from './ad-form';
import type { Ad } from './types';

const valid: AdFormValues = {
  ...EMPTY_AD_FORM,
  title: '  Summer offer ',
  imageUrl: 'https://cdn.example.com/banner.png',
  clickUrl: 'https://example.com/offer',
  priority: '10',
  isActive: true,
  scheduleMode: 'custom',
};

describe('validateAdForm', () => {
  it('accepts a complete form', () => {
    expect(validateAdForm(valid)).toEqual({});
  });

  it('requires title and both URLs', () => {
    const errors = validateAdForm({ ...EMPTY_AD_FORM, title: '   ' });
    expect(errors.title).toBe('Title is required.');
    expect(errors.imageUrl).toBe('Upload an image or paste an image URL.');
    expect(errors.clickUrl).toBe('URL is required.');
  });

  it('rejects non-http URLs and over-long values', () => {
    expect(validateAdForm({ ...valid, imageUrl: 'javascript:alert(1)' }).imageUrl).toMatch(/http/);
    expect(validateAdForm({ ...valid, clickUrl: 'ftp://example.com' }).clickUrl).toMatch(/http/);
    expect(validateAdForm({ ...valid, clickUrl: 'example.com' }).clickUrl).toMatch(/http/);
    expect(validateAdForm({ ...valid, title: 'x'.repeat(192) }).title).toMatch(/191/);
    expect(validateAdForm({ ...valid, imageUrl: `https://example.com/${'a'.repeat(510)}` }).imageUrl).toMatch(/512/);
  });

  it('checks priority is a whole number within range', () => {
    expect(validateAdForm({ ...valid, priority: '' }).priority).toMatch(/whole number/);
    expect(validateAdForm({ ...valid, priority: '1.5' }).priority).toMatch(/whole number/);
    expect(validateAdForm({ ...valid, priority: '-1' }).priority).toMatch(/between/);
    expect(validateAdForm({ ...valid, priority: '10001' }).priority).toMatch(/between/);
    expect(validateAdForm({ ...valid, priority: '10000' }).priority).toBeUndefined();
  });

  it('rejects an end before the start', () => {
    expect(validateAdForm({ ...valid, startAt: '2026-10-02T10:00', endAt: '2026-10-01T10:00' }).endAt).toMatch(/after the start/);
    expect(validateAdForm({ ...valid, startAt: '2026-10-01T10:00', endAt: '2026-10-01T10:00' }).endAt).toBeUndefined();
  });

  it('rejects an unknown placement', () => {
    expect(validateAdForm({ ...valid, placement: 'POPUP' as never }).placement).toBeDefined();
  });

  it('requires a positive duration amount in duration mode', () => {
    expect(
      validateAdForm({
        ...valid,
        scheduleMode: 'duration',
        durationAmount: '0',
        durationUnit: 'seconds',
        startAt: '2026-10-01T10:00:00',
        endAt: '2026-10-01T10:00:30',
      }).durationAmount,
    ).toMatch(/whole number/);
    expect(
      validateAdForm({
        ...valid,
        scheduleMode: 'duration',
        durationAmount: '30',
        durationUnit: 'seconds',
        startAt: '2026-10-01T10:00:00',
        endAt: '2026-10-01T10:00:30',
      }).durationAmount,
    ).toBeUndefined();
  });
});

describe('payload conversion', () => {
  it('trims strings, converts priority and maps empty dates to null', () => {
    expect(toAdPayload(valid)).toEqual({
      title: 'Summer offer',
      imageUrl: 'https://cdn.example.com/banner.png',
      clickUrl: 'https://example.com/offer',
      placement: 'HOME',
      priority: 10,
      isActive: true,
      startAt: null,
      endAt: null,
    });
  });

  it('round-trips datetime-local values through ISO including seconds', () => {
    const iso = fromLocalInput('2026-10-01T14:30:45');
    expect(iso).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:45\.000Z$/);
    expect(toLocalInput(iso)).toBe('2026-10-01T14:30:45');
    expect(fromLocalInput('')).toBeNull();
    expect(fromLocalInput('not a date')).toBeNull();
    expect(toLocalInput(null)).toBe('');
  });

  it('fills the form from an existing ad', () => {
    const ad: Ad = {
      id: 'a1',
      title: 'T',
      imageUrl: 'https://i.example.com/a.png',
      clickUrl: 'https://example.com',
      placement: 'COMMENTARY',
      priority: 3,
      isActive: false,
      isVisibleNow: false,
      startAt: null,
      endAt: null,
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
    };
    expect(fromAd(ad)).toEqual({
      title: 'T',
      imageUrl: ad.imageUrl,
      clickUrl: ad.clickUrl,
      placement: 'COMMENTARY',
      priority: '3',
      isActive: false,
      startAt: '',
      endAt: '',
      imageMode: 'url',
      scheduleMode: 'custom',
      durationAmount: '3',
      durationUnit: 'hours',
    });
  });

  it('new ad form defaults to 3 hours from now', () => {
    const form = newAdForm(new Date('2026-10-01T12:00:00'));
    expect(form.scheduleMode).toBe('duration');
    expect(form.durationAmount).toBe('3');
    expect(form.durationUnit).toBe('hours');
    expect(form.isActive).toBe(true);
    expect(form.startAt).toBeTruthy();
    expect(form.endAt).toBeTruthy();
    expect(Date.parse(fromLocalInput(form.endAt!)!) - Date.parse(fromLocalInput(form.startAt!)!)).toBe(3 * 60 * 60 * 1000);
  });

  it('applyDuration supports seconds and days', () => {
    const thirtySec = applyDuration(30, 'seconds', new Date('2026-10-01T10:00:00'));
    expect(thirtySec.scheduleMode).toBe('duration');
    expect(thirtySec.durationAmount).toBe('30');
    expect(thirtySec.durationUnit).toBe('seconds');
    expect(Date.parse(fromLocalInput(thirtySec.endAt!)!) - Date.parse(fromLocalInput(thirtySec.startAt!)!)).toBe(30_000);

    const oneDay = applyDuration(1, 'days', new Date('2026-10-01T10:00:00'));
    expect(Date.parse(fromLocalInput(oneDay.endAt!)!) - Date.parse(fromLocalInput(oneDay.startAt!)!)).toBe(86_400_000);
  });

  it('parseDurationAmount and durationHint', () => {
    expect(parseDurationAmount('30')).toBe(30);
    expect(parseDurationAmount('0')).toBeNull();
    expect(durationHint('30', 'seconds')).toMatch(/30 second/);
    expect(durationHint('1', 'hours')).toMatch(/1 hour/);
  });
});

describe('isHttpUrl', () => {
  it('accepts only http(s) URLs with a host', () => {
    expect(isHttpUrl('https://example.com')).toBe(true);
    expect(isHttpUrl('http://localhost:3000/a')).toBe(true);
    expect(isHttpUrl('data:image/png;base64,AAAA')).toBe(false);
    expect(isHttpUrl('/relative')).toBe(false);
  });
});

describe('adState', () => {
  const now = Date.parse('2026-10-01T12:00:00Z');
  it('derives the display state from isActive and the schedule', () => {
    expect(adState({ isActive: false, startAt: null, endAt: null }, now)).toBe('inactive');
    expect(adState({ isActive: true, startAt: null, endAt: null }, now)).toBe('visible');
    expect(adState({ isActive: true, startAt: '2026-10-02T00:00:00Z', endAt: null }, now)).toBe('scheduled');
    expect(adState({ isActive: true, startAt: null, endAt: '2026-09-30T00:00:00Z' }, now)).toBe('expired');
    expect(adState({ isActive: true, startAt: '2026-09-30T00:00:00Z', endAt: '2026-10-02T00:00:00Z' }, now)).toBe('visible');
  });
});
