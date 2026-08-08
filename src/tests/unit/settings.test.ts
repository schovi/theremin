import { describe, it, expect, beforeEach, vi } from 'vitest';

import {
  DEFAULT_PLACEMENT,
  DEFAULT_SETTINGS,
  SETTINGS_LIMITS,
  SettingsStore,
  sanitizeSettings,
} from '../../app/settings';
import type { Settings, SettingsStorage } from '../../app/settings';

class MemoryStorage implements SettingsStorage {
  readonly map = new Map<string, string>();

  writes = 0;

  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.writes += 1;
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }
}

const KEY = 'test.settings';

describe('sanitizing settings', () => {
  it('produces the documented defaults from nothing at all', () => {
    const fresh = sanitizeSettings(undefined);

    expect(fresh).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings({})).toEqual(DEFAULT_SETTINGS);
    // Nested objects must be fresh copies, or one store would mutate the module defaults.
    expect(fresh.placement).not.toBe(DEFAULT_SETTINGS.placement);
    expect(fresh.placement).toEqual(DEFAULT_PLACEMENT);
    expect(fresh.pitchRange).not.toBe(DEFAULT_SETTINGS.pitchRange);
    fresh.placement.scale = 99;
    expect(DEFAULT_SETTINGS.placement.scale).toBe(1);
  });

  it('coerces corrupt values without throwing', () => {
    const corrupt = sanitizeSettings({
      version: 'banana',
      facingMode: 'sideways',
      mirrorPreview: 'yes',
      captureHeight: 1080,
      controlPoint: 'elbow',
      sensitivity: '3',
      smoothing: 42,
      masterVolume: -8,
      muted: null,
      pitchRange: 'nope',
      placement: { offsetX: Number.NaN, scale: 1000, rotationY: 'x' },
      unknownKey: 'ignored',
    });

    expect(corrupt.version).toBe(DEFAULT_SETTINGS.version);
    expect(corrupt.facingMode).toBe('user');
    expect(corrupt.mirrorPreview).toBe(DEFAULT_SETTINGS.mirrorPreview);
    expect(corrupt.captureHeight).toBe(DEFAULT_SETTINGS.captureHeight);
    expect(corrupt.controlPoint).toBe('palm');
    expect(corrupt.sensitivity).toBe(DEFAULT_SETTINGS.sensitivity);
    expect(corrupt.smoothing).toBe(SETTINGS_LIMITS.smoothing.max);
    expect(corrupt.masterVolume).toBe(SETTINGS_LIMITS.masterVolume.min);
    expect(corrupt.muted).toBe(DEFAULT_SETTINGS.muted);
    expect(corrupt.pitchRange).toEqual(DEFAULT_SETTINGS.pitchRange);
    expect(corrupt.placement.offsetX).toBe(DEFAULT_PLACEMENT.offsetX);
    expect(corrupt.placement.scale).toBe(SETTINGS_LIMITS.scale.max);
    expect(corrupt.placement.rotationY).toBe(DEFAULT_PLACEMENT.rotationY);
    expect(corrupt).not.toHaveProperty('unknownKey');
  });

  it('survives hostile input types', () => {
    for (const input of ['a string', 42, [], true, Number.NaN]) {
      expect(() => sanitizeSettings(input)).not.toThrow();
      expect(sanitizeSettings(input).version).toBe(DEFAULT_SETTINGS.version);
    }
  });

  it('keeps at least a 1.5x span between the frequency limits', () => {
    const squeezed = sanitizeSettings({ minFrequency: 400, maxFrequency: 500 });
    expect(squeezed.minFrequency).toBe(400);
    expect(squeezed.maxFrequency).toBe(600);

    // When the correction would run past the hard ceiling, the minimum drops instead.
    const tooHigh = sanitizeSettings({ minFrequency: 5000, maxFrequency: 5200 });
    expect(tooHigh.maxFrequency).toBe(SETTINGS_LIMITS.frequency.max);
    expect(tooHigh.maxFrequency / tooHigh.minFrequency).toBeCloseTo(
      SETTINGS_LIMITS.minFrequencyRatio,
      9,
    );

    // A sane range is left alone.
    const fine = sanitizeSettings({ minFrequency: 100, maxFrequency: 2000 });
    expect(fine.minFrequency).toBe(100);
    expect(fine.maxFrequency).toBe(2000);
  });

  it('carries an older payload forward instead of resetting it', () => {
    // v3 stored a boolean vibrato switch and called the skeleton "landmarks".
    const upgraded = sanitizeSettings({ vibrato: false, showLandmarks: true, masterVolume: 0.4 });
    expect(upgraded.vibratoMode).toBe('off');
    expect(upgraded.showSkeleton).toBe(true);
    expect(upgraded.masterVolume).toBeCloseTo(0.4, 12);

    // `vibrato: true` only ever meant "the old fixed depth", so it takes the new default.
    expect(sanitizeSettings({ vibrato: true }).vibratoMode).toBe(DEFAULT_SETTINGS.vibratoMode);
    // An explicit new-style choice always wins over the legacy field.
    expect(sanitizeSettings({ vibrato: false, vibratoMode: 'rich' }).vibratoMode).toBe('rich');
    expect(sanitizeSettings({ vibratoMode: 'wobble' }).vibratoMode).toBe(
      DEFAULT_SETTINGS.vibratoMode,
    );
  });

  it('widens a calibrated range that is too narrow to play', () => {
    const tight = sanitizeSettings({ pitchRange: { near: 0.3, far: 0.31 } });
    expect(tight.pitchRange.far - tight.pitchRange.near).toBeCloseTo(
      SETTINGS_LIMITS.minRangeSpan,
      12,
    );
    expect(tight.pitchRange.near).toBe(0.3);

    const inverted = sanitizeSettings({ volumeRange: { near: 0.6, far: 0.2 } });
    expect(inverted.volumeRange.far).toBeGreaterThan(inverted.volumeRange.near);
  });
});

describe('SettingsStore', () => {
  let storage: MemoryStorage;

  beforeEach(() => {
    storage = new MemoryStorage();
  });

  it('starts from defaults and notifies with exactly the changed keys', () => {
    const store = new SettingsStore(storage, KEY);
    const seen: { keys: string[]; muted: boolean }[] = [];
    store.subscribe((settings, changed) => {
      seen.push({ keys: [...changed].sort(), muted: settings.muted });
    });

    expect(store.current).toEqual(DEFAULT_SETTINGS);

    store.update({ muted: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.keys).toEqual(['muted']);
    expect(seen[0]!.muted).toBe(true);

    store.update({ masterVolume: 0.2, showDiagnostics: true });
    expect(seen[1]!.keys).toEqual(['masterVolume', 'showDiagnostics']);
    expect(store.current.masterVolume).toBeCloseTo(0.2, 12);
  });

  it('does not notify for a no-op update', () => {
    const store = new SettingsStore(storage, KEY);
    const listener = vi.fn();
    store.subscribe(listener);

    store.update({});
    store.update({ muted: DEFAULT_SETTINGS.muted });
    store.update({ pitchRange: { ...DEFAULT_SETTINGS.pitchRange } });
    // Out-of-range values that sanitize back to the current value are also no-ops.
    store.update({ sensitivity: DEFAULT_SETTINGS.sensitivity });
    expect(listener).not.toHaveBeenCalled();

    store.update({ pitchRange: { near: 0.2, far: 0.8 } });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('unsubscribes cleanly', () => {
    const store = new SettingsStore(storage, KEY);
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    store.update({ muted: true });
    unsubscribe();
    store.update({ muted: false });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('restores factory defaults on reset', () => {
    const store = new SettingsStore(storage, KEY);
    store.update({ muted: true, masterVolume: 0.1, placement: { ...DEFAULT_PLACEMENT, scale: 2 } });
    expect(store.current.placement.scale).toBe(2);

    const listener = vi.fn();
    store.subscribe(listener);
    store.reset();

    expect(store.current).toEqual(DEFAULT_SETTINGS);
    expect(listener).toHaveBeenCalledTimes(1);
    const changed = listener.mock.calls[0]![1] as ReadonlySet<keyof Settings>;
    expect(changed.has('muted')).toBe(true);
    expect(changed.size).toBe(Object.keys(DEFAULT_SETTINGS).length);
  });

  it('persists JSON that round-trips through the sanitizer', () => {
    const store = new SettingsStore(storage, KEY);
    store.update({ muted: true, minFrequency: 200, maxFrequency: 1200, smoothing: 0.8 });
    store.flush();

    const raw = storage.getItem(KEY);
    expect(raw).not.toBeNull();
    const parsed = sanitizeSettings(JSON.parse(raw!));
    expect(parsed).toEqual(store.current);

    // A second store reads exactly the same state back.
    expect(new SettingsStore(storage, KEY).current).toEqual(store.current);
  });

  it('debounces writes and flushes them on dispose', () => {
    vi.useFakeTimers();
    try {
      const store = new SettingsStore(storage, KEY);
      store.update({ muted: true });
      store.update({ masterVolume: 0.3 });
      expect(storage.writes).toBe(0);

      vi.advanceTimersByTime(250);
      expect(storage.writes).toBe(1);
      expect(sanitizeSettings(JSON.parse(storage.getItem(KEY)!)).masterVolume).toBeCloseTo(0.3, 12);

      store.update({ muted: false });
      store.dispose();
      expect(storage.writes).toBe(2);
      // Listeners are dropped by dispose, so a later timer cannot resurrect them.
      vi.advanceTimersByTime(1000);
      expect(storage.writes).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps working when storage refuses to write', () => {
    const hostile: SettingsStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => undefined,
    };
    const store = new SettingsStore(hostile, KEY);

    expect(() => store.update({ muted: true })).not.toThrow();
    expect(() => store.flush()).not.toThrow();
    expect(store.current.muted).toBe(true);
  });

  it('falls back to defaults when the stored payload is corrupt', () => {
    storage.map.set(KEY, '{not json at all');
    expect(new SettingsStore(storage, KEY).current).toEqual(DEFAULT_SETTINGS);

    storage.map.set(KEY, 'null');
    expect(new SettingsStore(storage, KEY).current).toEqual(DEFAULT_SETTINGS);

    storage.map.set(KEY, JSON.stringify({ masterVolume: 'loud', muted: true }));
    const partial = new SettingsStore(storage, KEY).current;
    expect(partial.masterVolume).toBe(DEFAULT_SETTINGS.masterVolume);
    expect(partial.muted).toBe(true);
  });

  it('reads settings saved under an older storage key', () => {
    const legacyKey = 'test.settings.old';
    storage.map.set(legacyKey, JSON.stringify({ masterVolume: 0.25, vibrato: false }));

    const store = new SettingsStore(storage, KEY, [legacyKey]);
    expect(store.current.masterVolume).toBeCloseTo(0.25, 12);
    expect(store.current.vibratoMode).toBe('off');

    // The next write lands under the current key; the old entry is simply left behind.
    store.update({ muted: true });
    store.flush();
    expect(sanitizeSettings(JSON.parse(storage.getItem(KEY)!)).masterVolume).toBeCloseTo(0.25, 12);
  });

  it('prefers the current key over an older one', () => {
    const legacyKey = 'test.settings.old';
    storage.map.set(legacyKey, JSON.stringify({ masterVolume: 0.25 }));
    storage.map.set(KEY, JSON.stringify({ masterVolume: 0.9 }));

    expect(new SettingsStore(storage, KEY, [legacyKey]).current.masterVolume).toBeCloseTo(0.9, 12);
  });

  it('runs without any storage at all', () => {
    const store = new SettingsStore(null, KEY);
    store.update({ muted: true });
    expect(store.current.muted).toBe(true);
    expect(() => store.flush()).not.toThrow();
  });

  it('keeps going when a listener throws', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const store = new SettingsStore(storage, KEY);
    const good = vi.fn();
    store.subscribe(() => {
      throw new Error('listener exploded');
    });
    store.subscribe(good);

    expect(() => store.update({ muted: true })).not.toThrow();
    expect(good).toHaveBeenCalledTimes(1);
    expect(store.current.muted).toBe(true);
    expect(errorSpy).toHaveBeenCalled();
  });
});
