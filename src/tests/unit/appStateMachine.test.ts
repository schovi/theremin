import { describe, it, expect, vi } from 'vitest';

import { APP_STATES, AppStateMachine, STATE_COPY } from '../../app/AppStateMachine';
import type { AppErrorInfo, AppState, StateChange } from '../../app/AppStateMachine';

/** Legal route from `intro` to every state, so tests never rely on illegal jumps. */
const ROUTES: Readonly<Record<AppState, readonly AppState[]>> = {
  intro: [],
  requestingCamera: ['requestingCamera'],
  loadingModel: ['requestingCamera', 'loadingModel'],
  placement: ['requestingCamera', 'loadingModel', 'placement'],
  calibrating: ['requestingCamera', 'loadingModel', 'placement', 'calibrating'],
  ready: ['requestingCamera', 'loadingModel', 'ready'],
  playing: ['requestingCamera', 'loadingModel', 'ready', 'playing'],
  noHands: ['requestingCamera', 'loadingModel', 'ready', 'noHands'],
  permissionDenied: ['requestingCamera', 'permissionDenied'],
  cameraUnsupported: ['cameraUnsupported'],
  error: ['error'],
};

function machineIn(state: AppState): AppStateMachine {
  const machine = new AppStateMachine();
  for (const step of ROUTES[state]) {
    expect(machine.transition(step)).toBe(true);
  }
  expect(machine.current).toBe(state);
  return machine;
}

function error(kind: AppErrorInfo['kind']): AppErrorInfo {
  return { kind, message: `${kind} failed`, recoverable: true };
}

describe('transitions', () => {
  it('starts in intro and walks the acquisition sequence, notifying each step', () => {
    const machine = new AppStateMachine();
    const changes: StateChange[] = [];
    machine.subscribe((change) => changes.push({ ...change }));

    expect(machine.current).toBe('intro');
    expect(machine.transition('requestingCamera')).toBe(true);
    expect(machine.transition('loadingModel')).toBe(true);
    expect(machine.transition('placement')).toBe(true);

    expect(changes.map((change) => `${change.from}->${change.to}`)).toEqual([
      'intro->requestingCamera',
      'requestingCamera->loadingModel',
      'loadingModel->placement',
    ]);
    expect(machine.current).toBe('placement');
  });

  it('rejects an illegal transition without changing state or notifying', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const machine = new AppStateMachine();
    const listener = vi.fn();
    machine.subscribe(listener);

    expect(machine.canTransition('playing')).toBe(false);
    expect(machine.transition('playing')).toBe(false);
    expect(machine.current).toBe('intro');
    expect(listener).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();

    // A legal one from the same state still works afterwards.
    expect(machine.transition('requestingCamera')).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('treats a transition to the current state as a no-op', () => {
    const machine = machineIn('ready');
    const listener = vi.fn();
    machine.subscribe(listener);

    expect(machine.canTransition('ready')).toBe(true);
    expect(machine.transition('ready')).toBe(false);
    expect(machine.current).toBe('ready');
    expect(listener).not.toHaveBeenCalled();

    // ...but an error handed to a self-transition is still recorded.
    machine.transition('ready', error('audio'));
    expect(machine.context.error?.kind).toBe('audio');
  });

  it('clears the error context when it leaves an error state', () => {
    const machine = new AppStateMachine();
    machine.transition('error', error('unknown'));

    expect(machine.current).toBe('error');
    expect(machine.context.error?.kind).toBe('unknown');

    expect(machine.transition('requestingCamera')).toBe(true);
    expect(machine.context.error).toBeNull();
  });

  it('disarms the instrument whenever it returns to a pre-flight state', () => {
    const machine = machineIn('playing');
    machine.setInstrumentArmed(true);
    expect(machine.context.instrumentArmed).toBe(true);
    expect(machine.isLive).toBe(true);

    machine.transition('intro');
    expect(machine.context.instrumentArmed).toBe(false);
    expect(machine.isLive).toBe(false);
  });
});

describe('failure routing', () => {
  it('sends each error kind to the state that has the right recovery affordance', () => {
    const permission = machineIn('requestingCamera');
    permission.fail(error('camera-permission'));
    expect(permission.current).toBe('permissionDenied');
    expect(permission.context.error?.kind).toBe('camera-permission');

    const unavailable = machineIn('requestingCamera');
    unavailable.fail(error('camera-unavailable'));
    expect(unavailable.current).toBe('cameraUnsupported');

    const webgl = new AppStateMachine();
    webgl.fail(error('webgl-unavailable'));
    expect(webgl.current).toBe('cameraUnsupported');

    for (const kind of ['model-download', 'wasm-init', 'audio', 'xr-session', 'unknown'] as const) {
      const machine = machineIn('loadingModel');
      machine.fail(error(kind));
      expect(machine.current).toBe('error');
      expect(machine.context.error?.kind).toBe(kind);
    }
  });

  it('lets the user retry from every terminal state', () => {
    for (const state of ['permissionDenied', 'cameraUnsupported', 'error'] as const) {
      const machine = machineIn(state);
      expect(machine.transition('requestingCamera')).toBe(true);
      expect(machine.context.error).toBeNull();
    }
  });
});

describe('listeners', () => {
  it('keeps the transition and the other listeners alive when one throws', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const machine = new AppStateMachine();
    const after = vi.fn();

    machine.subscribe(() => {
      throw new Error('listener exploded');
    });
    machine.subscribe(after);

    expect(machine.transition('requestingCamera')).toBe(true);
    expect(machine.current).toBe('requestingCamera');
    expect(after).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalled();
  });

  it('stops notifying after unsubscribe and dispose', () => {
    const machine = new AppStateMachine();
    const one = vi.fn();
    const two = vi.fn();
    const unsubscribe = machine.subscribe(one);
    machine.subscribe(two);

    machine.transition('requestingCamera');
    unsubscribe();
    machine.transition('loadingModel');
    expect(one).toHaveBeenCalledTimes(1);
    expect(two).toHaveBeenCalledTimes(2);

    machine.dispose();
    machine.transition('ready');
    expect(two).toHaveBeenCalledTimes(2);
  });
});

describe('state table completeness', () => {
  it('gives every state copy and a way out', () => {
    expect(new Set(Object.keys(STATE_COPY))).toEqual(new Set(APP_STATES));

    for (const state of APP_STATES) {
      const copy = STATE_COPY[state];
      expect(copy.title.length).toBeGreaterThan(0);
      expect(copy.body.length).toBeGreaterThan(0);

      const machine = machineIn(state);
      const exits = APP_STATES.filter((other) => other !== state && machine.canTransition(other));
      expect(exits.length).toBeGreaterThan(0);
    }
  });

  it('lets any live state fall into error and come back', () => {
    for (const state of ['placement', 'calibrating', 'ready', 'playing', 'noHands'] as const) {
      const machine = machineIn(state);
      expect(machine.transition('error', error('unknown'))).toBe(true);
      expect(machine.transition('ready')).toBe(true);
    }
  });
});
