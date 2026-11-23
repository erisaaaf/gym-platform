import { describe, expect, it } from 'vitest';
import {
  currencySchema,
  gymNameSchema,
  gymSlugSchema,
  isSupportedTimeZone,
  localeSchema,
  RESERVED_SLUGS,
  SUPPORTED_CURRENCIES,
  SUPPORTED_LOCALES,
} from '../src';

describe('gym slug (same rule as the gyms_slug_format CHECK)', () => {
  it.each(['illyrian-gym', 'a-b', 'abc', 'gym2026', 'a'.repeat(50)])('accepts %s', (slug) => {
    expect(gymSlugSchema.safeParse(slug).success).toBe(true);
  });
  it.each([
    '-abc',
    'abc-',
    'a--b',
    'Abc',
    'ab_c',
    'ab.c',
    'ab c',
    'ab',
    '',
    'a'.repeat(51),
    'ä-gym',
  ])('rejects %j', (slug) => {
    expect(gymSlugSchema.safeParse(slug).success).toBe(false);
  });
  it('rejects reserved slugs', () => {
    for (const slug of RESERVED_SLUGS) expect(gymSlugSchema.safeParse(slug).success).toBe(false);
  });
});

describe('gym name', () => {
  it('accepts normal names, rejects padding, empty, too long and control characters', () => {
    expect(gymNameSchema.safeParse('Illyrian Gym & CrossFit').success).toBe(true);
    for (const bad of ['', ' padded', 'padded ', 'x'.repeat(201), 'line\nbreak', 'nul\u0000']) {
      expect(gymNameSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('currency and locale (pilot allow-lists)', () => {
  it('accepts exactly the approved values', () => {
    expect(SUPPORTED_CURRENCIES).toEqual(['EUR']);
    expect(SUPPORTED_LOCALES).toEqual(['en', 'sq', 'de']);
    expect(currencySchema.safeParse('EUR').success).toBe(true);
    for (const bad of ['USD', 'eur', 'EU', ''])
      expect(currencySchema.safeParse(bad).success).toBe(false);
    for (const ok of SUPPORTED_LOCALES) expect(localeSchema.safeParse(ok).success).toBe(true);
    for (const bad of ['fr', 'EN', 'en-US', ''])
      expect(localeSchema.safeParse(bad).success).toBe(false);
  });
});

describe('time zone', () => {
  it('accepts every zone Node lists, plus UTC', () => {
    for (const zone of [...Intl.supportedValuesOf('timeZone'), 'UTC']) {
      expect(isSupportedTimeZone(zone), zone).toBe(true);
    }
  });
  it('accepts legitimate IANA aliases that Node does not list', () => {
    for (const zone of [
      'Europe/Kyiv',
      'Asia/Kolkata',
      'Etc/UTC',
      'Europe/Belgrade',
      'Europe/Tirane',
      'Europe/Berlin',
    ]) {
      expect(isSupportedTimeZone(zone), zone).toBe(true);
    }
  });
  it('rejects unknown or malformed values', () => {
    for (const zone of [
      'Mars/Olympus',
      'Europe/',
      '/Berlin',
      '',
      'Europe/Berlin; DROP',
      'x'.repeat(65),
    ]) {
      expect(isSupportedTimeZone(zone), zone).toBe(false);
    }
  });
});
