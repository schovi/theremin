/**
 * Vanilla-DOM implementation of `UiShell`.
 *
 * The shell owns no application state. It renders three stacked layers — camera video,
 * transparent overlay canvas, chrome — and projects the view models it is handed. The only
 * private state it keeps is presentational: whether the settings drawer is open, whether the
 * reset button is armed, and per-element caches so the per-frame setters can skip DOM writes.
 */

import './styles.css';

import { STATE_COPY } from '../app/AppStateMachine';
import type { AppErrorInfo, AppState } from '../app/AppStateMachine';
import { DEFAULT_SETTINGS, SETTINGS_LIMITS } from '../app/settings';
import type { PlacementSettings, Settings } from '../app/settings';
import { classNames, el, formatHz, formatMs, svgIcon } from './dom';
import type { ElChild, IconName } from './dom';
import type {
  CalibrationViewModel,
  DiagnosticsSnapshot,
  LiveReadout,
  UiCallbacks,
  UiCapabilities,
  UiShell,
  UiSurfaces,
} from './uiTypes';

/** States in which the persistent chrome (readout + transport) is shown. */
const CHROME_STATES: ReadonlySet<AppState> = new Set<AppState>([
  'placement',
  'calibrating',
  'ready',
  'playing',
  'noHands',
]);

type PanelKind = 'intro' | 'loading' | 'permission' | 'error';

/** `cameraUnsupported` reuses the error panel: same shape, same recovery affordance. */
const PANEL_FOR_STATE: Readonly<Record<AppState, PanelKind | null>> = {
  intro: 'intro',
  requestingCamera: 'loading',
  loadingModel: 'loading',
  placement: null,
  calibrating: null,
  ready: null,
  playing: null,
  noHands: null,
  permissionDenied: 'permission',
  cameraUnsupported: 'error',
  error: 'error',
};

/** `STATE_COPY`, with the few overrides the shell's larger panels want. */
const COPY: Readonly<Record<AppState, { title: string; body: string }>> = {
  ...STATE_COPY,
  intro: {
    title: 'Virtual Theremin',
    body:
      'Play a theremin in the air. The camera watches your hands: one hand shapes the pitch, ' +
      'the other shapes the volume. No extra hardware and no account.',
  },
  requestingCamera: {
    title: 'Waiting for camera permission',
    body: 'Your browser is asking for camera access. Choose Allow to continue.',
  },
  loadingModel: {
    title: 'Loading hand tracking',
    body: 'Preparing the on-device hand-tracking model. This runs entirely in your browser.',
  },
};

const PRIVACY_TEXT =
  'Your camera image never leaves this device. Frames are processed locally in your browser; ' +
  'nothing is uploaded.';
const MICROPHONE_TEXT =
  'The microphone is never requested. The instrument only produces sound, it never listens.';
const PERMISSION_HELP =
  'Open the padlock or camera icon in the address bar, set Camera to Allow, then try again. ' +
  'On iOS check Settings, Safari, Camera. Some browsers need the page reloaded afterwards.';
const PLACEMENT_HINT = 'Drag to move · pinch or scroll to resize · two-finger twist to rotate';

const RESET_ARM_MS = 4000;
const TOAST_MS = 4000;
const UNIT_RANGE = { min: 0, max: 1 };

/** Keys of `Settings` whose value is assignable to `T`; keeps the binders type-safe. */
type SettingKey<T> = {
  [K in keyof Settings]-?: Settings[K] extends T ? K : never;
}[keyof Settings];

interface Bounds {
  min: number;
  max: number;
}

const clamp = (value: number, min: number, max: number): number =>
  value < min ? min : value > max ? max : value;

const div = (cls: string, ...kids: ElChild[]): HTMLDivElement => el('div', { class: cls }, ...kids);
const sp = (cls: string, ...kids: ElChild[]): HTMLSpanElement =>
  el('span', { class: cls }, ...kids);
const unit = (text: string): HTMLSpanElement => sp('unit', text);

function setText(node: HTMLElement, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

function setPressed(button: HTMLButtonElement, pressed: boolean): void {
  button.setAttribute('aria-pressed', pressed ? 'true' : 'false');
}

/**
 * A single text slot that only touches the DOM when its value actually changes.
 * `format` runs on change only, so the per-frame path allocates nothing while values hold.
 */
function cell(node: HTMLElement, format: (value: number) => string = String): (v: number) => void {
  let last = Number.NaN;
  return (value) => {
    if (value === last) return;
    last = value;
    node.textContent = format(value);
  };
}

function textCell(node: HTMLElement): (value: string) => void {
  let last: string | null = null;
  return (value) => {
    if (value === last) return;
    last = value;
    node.textContent = value;
  };
}

interface Btn {
  button: HTMLButtonElement;
  label: HTMLSpanElement;
}

function makeButton(testid: string, text: string, icon: IconName | null, extra?: string): Btn {
  const label = sp('btn__label', text);
  const attrs = { type: 'button' };
  const cls = classNames('btn', extra);
  const button = el('button', { testid, class: cls, attrs }, icon && svgIcon(icon), label);
  return { button, label };
}

// --- settings drawer field factories -----------------------------------------
// The test id doubles as the element id, so every label/control pair is associated by
// construction and there is only one string to keep in sync.

interface Field {
  row: HTMLElement;
  input: HTMLInputElement;
}
interface RangeField extends Field {
  output: HTMLOutputElement;
}
interface SegmentField {
  row: HTMLElement;
  inputs: readonly HTMLInputElement[];
}

function checkField(testid: string, text: string): Field {
  const input = el('input', { id: testid, testid, class: 'check', attrs: { type: 'checkbox' } });
  const row = el('label', { class: 'field field--check', attrs: { for: testid } });
  row.append(input, sp('field__label', text));
  return { row, input };
}

function rangeField(testid: string, text: string, bounds: Bounds, step: number): RangeField {
  const attrs = { type: 'range', min: bounds.min, max: bounds.max, step };
  const input = el('input', { id: testid, testid, class: 'range', attrs });
  const output = el('output', { class: 'field__value', attrs: { for: testid } });
  const label = el('label', { class: 'field__label', text, attrs: { for: testid } });
  return { row: div('field field--range', label, output, input), input, output };
}

function numberField(testid: string, text: string, bounds: Bounds, suffix: string): Field {
  const attrs = { type: 'number', min: bounds.min, max: bounds.max, step: 1, inputmode: 'numeric' };
  const input = el('input', { id: testid, testid, class: 'number', attrs });
  const label = el('label', { class: 'field__label', text, attrs: { for: testid } });
  const row = div('field field--number', label, sp('field__control', input, unit(suffix)));
  return { row, input };
}

function segmentField(
  testid: string,
  text: string,
  options: readonly { value: string; label: string }[],
): SegmentField {
  const items = options.map((option) => {
    const id = `${testid}-${option.value}`;
    const attrs = { type: 'radio', name: testid, value: option.value };
    const input = el('input', { id, class: 'segment__input', attrs });
    const label = el('label', { text: option.label, attrs: { for: id } });
    return { input, wrap: sp('segment__item', input, label) };
  });
  const legend = el('legend', { class: 'field__label', text });
  const segment = div('segment', ...items.map((item) => item.wrap));
  const row = el('fieldset', { class: 'field field--segment', testid }, legend, segment);
  return { row, inputs: items.map((item) => item.input) };
}

export function createUiShell(container: HTMLElement, callbacks: UiCallbacks): UiShell {
  const cleanups: (() => void)[] = [];
  const on = <K extends keyof HTMLElementEventMap>(
    target: HTMLElement,
    type: K,
    handler: () => void,
  ): void => {
    target.addEventListener(type, handler);
    cleanups.push(() => target.removeEventListener(type, handler));
  };

  // --- stage -----------------------------------------------------------------
  const ariaHidden = { 'aria-hidden': 'true' };
  const video = el('video', { class: 'stage__video', testid: 'camera-video', attrs: ariaHidden });
  video.autoplay = true;
  video.muted = true;
  video.playsInline = true;
  // Attributes as well as properties: some engines only honour the markup form for autoplay.
  for (const flag of ['autoplay', 'muted', 'playsinline', 'webkit-playsinline']) {
    video.setAttribute(flag, '');
  }
  const canvas = el('canvas', {
    class: 'stage__canvas',
    testid: 'scene-canvas',
    attrs: ariaHidden,
  });
  const stage = el('div', { class: 'stage', testid: 'stage' }, video, canvas);

  // --- readout ---------------------------------------------------------------
  const noteEl = el('span', { class: 'readout__note', testid: 'note-name', text: '—' });
  const centsEl = el('span', { class: 'readout__cents', testid: 'note-cents', text: '0' });
  const tuner = div('tuner', el('i', { class: 'tuner__needle' }));
  const freqEl = el('span', { class: 'readout__hz', testid: 'frequency-value', text: '0.0' });
  const volumeEl = el('span', { class: 'readout__vol', testid: 'volume-value', text: '0' });
  const meter = div('meter', el('i', { class: 'meter__fill' }));
  const pitchPill = el('span', { class: 'pill pill--pitch', testid: 'pitch-hand-pill' });
  const volumePill = el('span', { class: 'pill pill--volume', testid: 'volume-hand-pill' });
  const handCountEl = el('span', { class: 'readout__count', testid: 'hand-count', text: '0' });
  pitchPill.textContent = 'Pitch hand';
  volumePill.textContent = 'Volume hand';

  const readout = el(
    'section',
    {
      class: 'readout surface',
      testid: 'readout',
      // Changes every frame, so it must never be announced.
      attrs: { 'aria-live': 'off', 'aria-label': 'Live pitch and volume readout' },
    },
    div('readout__top', noteEl, div('readout__tune', centsEl, unit('cents'), tuner)),
    div('readout__row', freqEl, unit('Hz')),
    div('readout__row readout__row--meter', meter, volumeEl, unit('%')),
    div(
      'readout__pills',
      pitchPill,
      volumePill,
      sp('pill pill--count', handCountEl, unit('hands')),
    ),
  );

  // --- diagnostics -----------------------------------------------------------
  const diagValue = (testid: string): HTMLElement =>
    el('span', { class: 'diag__value', testid, text: '-' });
  const diagRow = (text: string, value: HTMLElement): HTMLElement =>
    div('diag__row', sp('diag__label', text), value);

  const dRenderFps = diagValue('diag-render-fps');
  const dInferenceFps = diagValue('diag-inference-fps');
  const dInferenceMs = diagValue('diag-inference-ms');
  const dResolution = diagValue('diag-resolution');
  const dHands = diagValue('diag-hands');
  const dTier = diagValue('diag-tier');
  const dMode = diagValue('diag-mode');
  const dTargetHz = diagValue('diag-target-hz');
  const dLatency = diagValue('diag-latency');
  const dDropped = diagValue('diag-dropped');

  const diagnostics = el(
    'section',
    { class: 'diagnostics surface', testid: 'diagnostics-panel', attrs: { 'aria-live': 'off' } },
    el('h2', { class: 'section__title', text: 'Diagnostics' }),
    diagRow('Render fps', dRenderFps),
    diagRow('Inference fps', dInferenceFps),
    diagRow('Inference ms', dInferenceMs),
    diagRow('Camera', dResolution),
    diagRow('Hands', dHands),
    diagRow('Tier', dTier),
    diagRow('Mode', dMode),
    diagRow('Target Hz', dTargetHz),
    diagRow('Audio latency ms', dLatency),
    diagRow('Dropped frames', dDropped),
  );

  // --- transport -------------------------------------------------------------
  const startBtn = makeButton('start-instrument', 'Start instrument', 'play', 'btn--primary');
  const stopBtn = makeButton('stop-instrument', 'Stop', 'stop');
  const muteBtn = makeButton('mute-toggle', 'Mute', 'sound');
  const switchBtn = makeButton('switch-camera', 'Switch camera', 'camera');
  const repositionBtn = makeButton('reposition', 'Reposition', 'move', 'needs-model');
  const calibrateBtn = makeButton('calibrate', 'Calibrate', 'target', 'needs-model');
  const swapBtn = makeButton('swap-hands', 'Swap hands', 'swap');
  const settingsBtn = makeButton('settings-toggle', 'Settings', 'gear');
  const diagBtn = makeButton('diagnostics-toggle', 'Diagnostics', 'gauge');
  const xrBtn = makeButton('enter-xr', 'Enter AR', 'cube');
  const resetBtn = makeButton('reset-all', 'Reset', 'reset');

  const transportOrder = [
    startBtn,
    stopBtn,
    muteBtn,
    switchBtn,
    repositionBtn,
    calibrateBtn,
    swapBtn,
    settingsBtn,
    diagBtn,
    resetBtn,
  ];
  const transport = el(
    'nav',
    { class: 'transport surface', testid: 'transport', attrs: { 'aria-label': 'Instrument' } },
    ...transportOrder.map((entry) => entry.button),
  );

  // --- placement hint (non-blocking: it must never cover the stage) ----------
  const placementDone = makeButton('confirm-placement', 'Done', null, 'btn--primary');
  const placementReset = makeButton('reset-placement', 'Reset', null);
  const hintBar = el(
    'div',
    { class: 'hint surface', attrs: { role: 'status' } },
    sp('hint__text', PLACEMENT_HINT),
    sp('hint__actions', placementDone.button, placementReset.button),
  );

  // --- calibration sheet -----------------------------------------------------
  const calibTitleText = STATE_COPY.calibrating.title;
  const calibTitle = el('h2', {
    id: 'calibration-title',
    class: 'section__heading',
    testid: 'calibration-title',
    text: calibTitleText,
  });
  const calibStep = sp('sheet__step');
  const calibInstruction = el('p', {
    class: 'sheet__body',
    testid: 'calibration-instruction',
    text: STATE_COPY.calibrating.body,
  });
  const calibProgress = el(
    'div',
    {
      class: 'progress',
      testid: 'calibration-progress',
      attrs: { role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': 0 },
    },
    el('i', { class: 'progress__fill' }),
  );
  const calibSamples = sp('sheet__samples', '0 samples');
  const calibAdvance = makeButton('calibration-advance', 'Continue', null, 'btn--primary');
  const calibCancel = makeButton('calibration-cancel', 'Skip', null);
  const calibration = el(
    'section',
    {
      class: 'sheet surface',
      testid: 'calibration-panel',
      // Not modal: the player has to keep seeing themselves while they sweep.
      attrs: { role: 'dialog', 'aria-modal': 'false', 'aria-labelledby': 'calibration-title' },
    },
    div('sheet__head', calibTitle, calibStep),
    calibInstruction,
    calibProgress,
    div('sheet__foot', calibSamples, sp('sheet__actions', calibCancel.button, calibAdvance.button)),
  );

  const noHandsBadge = el('div', {
    class: 'badge',
    testid: 'no-hands-badge',
    text: 'No hands detected — hold your hands up',
    attrs: { role: 'status' },
  });
  const toast = el('div', {
    class: 'toast',
    testid: 'toast',
    attrs: { role: 'status', 'aria-live': 'polite' },
  });

  // --- settings drawer -------------------------------------------------------
  const lim = SETTINGS_LIMITS;
  const fSwapHands = checkField('setting-swap-hands', 'Swap pitch and volume hands');
  const fInvertPitch = checkField('setting-invert-pitch', 'Invert pitch');
  const fInvertVolume = checkField('setting-invert-volume', 'Invert volume');
  const fControlPoint = segmentField('setting-control-point', 'Control point', [
    { value: 'palm', label: 'Palm' },
    { value: 'indexTip', label: 'Index tip' },
  ]);
  const fSensitivity = rangeField('setting-sensitivity', 'Sensitivity', lim.sensitivity, 0.05);
  const fSmoothing = rangeField('setting-smoothing', 'Smoothing', UNIT_RANGE, 0.01);
  const fMinFreq = numberField('setting-min-frequency', 'Minimum pitch', lim.frequency, 'Hz');
  const fMaxFreq = numberField('setting-max-frequency', 'Maximum pitch', lim.frequency, 'Hz');
  const fMasterVolume = rangeField('setting-master-volume', 'Master volume', UNIT_RANGE, 0.01);
  const fVibrato = checkField('setting-vibrato', 'Vibrato');
  const fCapture = segmentField('setting-capture-height', 'Capture resolution', [
    { value: '360', label: '360p' },
    { value: '480', label: '480p' },
    { value: '720', label: '720p' },
  ]);
  const fMirror = checkField('setting-mirror-preview', 'Mirror preview');
  const fLandmarks = checkField('setting-show-landmarks', 'Show hand landmarks');
  const fReducedMotion = checkField('setting-reduced-motion', 'Reduced motion');
  const fScale = rangeField('setting-placement-scale', 'Instrument scale', lim.scale, 0.01);
  const fRotationY = rangeField('setting-rotation-y', 'Turn (yaw)', lim.rotation, 0.01);
  const fRotationX = rangeField('setting-rotation-x', 'Tilt (pitch)', lim.rotation, 0.01);

  const drawerClose = makeButton('settings-close', 'Close settings', 'close', 'btn--icon');
  const group = (title: string, ...rows: HTMLElement[]): HTMLElement =>
    el('section', { class: 'group' }, el('h3', { class: 'section__title', text: title }), ...rows);

  const drawer = el(
    'aside',
    {
      class: 'drawer surface',
      testid: 'settings-drawer',
      attrs: { role: 'dialog', 'aria-modal': 'false', 'aria-labelledby': 'settings-title' },
    },
    div(
      'drawer__head',
      el('h2', { id: 'settings-title', class: 'section__heading', text: 'Settings' }),
      drawerClose.button,
    ),
    group('Hands', fSwapHands.row, fInvertPitch.row, fInvertVolume.row, fControlPoint.row),
    group('Response', fSensitivity.row, fSmoothing.row),
    group('Sound', fMinFreq.row, fMaxFreq.row, fMasterVolume.row, fVibrato.row),
    group('Camera', fCapture.row, fMirror.row),
    group('Display', fLandmarks.row, fReducedMotion.row),
    group('Placement fine-tune', fScale.row, fRotationY.row, fRotationX.row),
  );

  // --- modal overlay ---------------------------------------------------------
  const stateTitle = el('h1', {
    id: 'state-title',
    class: 'panel__title',
    testid: 'state-title',
    attrs: { 'aria-live': 'polite' },
  });
  const stateBody = el('p', { class: 'panel__body' });
  const enableCamera = makeButton('enable-camera', 'Enable camera', null, 'btn--primary btn--wide');
  const retryCamera = makeButton('retry-camera', 'Try again', null, 'btn--primary btn--wide');
  const retryError = makeButton('retry-error', 'Try again', null, 'btn--primary btn--wide');

  const introPanel = el(
    'div',
    { class: 'panel__section', testid: 'intro-panel' },
    el('p', { class: 'panel__privacy', text: PRIVACY_TEXT }),
    el('p', { class: 'panel__note', text: MICROPHONE_TEXT }),
    div('panel__actions', enableCamera.button),
  );
  const loadingPanel = el(
    'div',
    { class: 'panel__section', testid: 'loading-panel' },
    el('div', { class: 'spinner', attrs: ariaHidden }),
  );
  const permissionPanel = el(
    'div',
    { class: 'panel__section', testid: 'permission-denied-panel' },
    el('p', { class: 'panel__note', text: PERMISSION_HELP }),
    div('panel__actions', retryCamera.button),
  );
  const errorMessage = el('p', { class: 'panel__error' });
  const errorHint = el('p', { class: 'panel__note', text: 'Reload the page to start over.' });
  const errorPanel = el(
    'div',
    { class: 'panel__section', testid: 'error-panel' },
    errorMessage,
    errorHint,
    div('panel__actions', retryError.button),
  );

  const overlay = el(
    'div',
    {
      class: 'overlay',
      testid: 'state-panel',
      attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'state-title' },
    },
    div(
      'panel surface',
      stateTitle,
      stateBody,
      introPanel,
      loadingPanel,
      permissionPanel,
      errorPanel,
    ),
  );

  const chrome = div(
    'chrome',
    readout,
    diagnostics,
    div('chrome__centre', noHandsBadge),
    div('chrome__bottom', hintBar, calibration, transport),
    drawer,
    toast,
  );
  const root = div('theremin', stage, chrome, overlay);
  container.append(root);

  // --- presentation state ----------------------------------------------------
  let state: AppState = 'intro';
  let error: AppErrorInfo | null = null;
  let settings: Readonly<Settings> = DEFAULT_SETTINGS;
  let caps: Readonly<UiCapabilities> = {
    canSwitchCamera: false,
    xrAvailable: false,
    xrActive: false,
    audioRunning: false,
    modelReady: false,
  };
  let calibrationModel: Readonly<CalibrationViewModel> | null = null;
  let drawerOpen = false;
  let resetTimer: number | null = null;
  let toastTimer: number | null = null;

  // --- settings binding ------------------------------------------------------
  const syncers: ((next: Readonly<Settings>) => void)[] = [];
  const asFixed2 = (value: number): string => value.toFixed(2);
  const asPercent = (value: number): string => `${Math.round(value * 100)}%`;
  const asDegrees = (value: number): string => `${Math.round((value * 180) / Math.PI)} deg`;

  const bindCheck = (field: Field, key: SettingKey<boolean>): void => {
    on(field.input, 'change', () => callbacks.onSettingChange(key, field.input.checked));
    syncers.push((next) => {
      field.input.checked = next[key];
    });
  };

  const bindRange = (
    field: RangeField,
    format: (value: number) => string,
    read: (next: Readonly<Settings>) => number,
    write: (value: number) => void,
  ): void => {
    on(field.input, 'input', () => {
      const value = Number(field.input.value);
      field.output.textContent = format(value);
      write(value);
    });
    syncers.push((next) => {
      const value = read(next);
      field.input.value = String(value);
      field.output.textContent = format(value);
    });
  };

  const bindSetting = (field: RangeField, key: SettingKey<number>, fmt = asFixed2): void =>
    bindRange(
      field,
      fmt,
      (next) => next[key],
      (value) => callbacks.onSettingChange(key, value),
    );

  const bindPlacement = (field: RangeField, key: keyof PlacementSettings, fmt = asFixed2): void =>
    bindRange(
      field,
      fmt,
      (next) => next.placement[key],
      (value) => {
        const patch: Partial<PlacementSettings> = {};
        patch[key] = value;
        callbacks.onPlacementChange(patch);
      },
    );

  // Number inputs commit on `change`, not `input`, so half-typed values are never applied.
  const bindNumber = (field: Field, key: SettingKey<number>): void => {
    on(field.input, 'change', () => {
      const value = Number(field.input.value);
      if (Number.isFinite(value)) callbacks.onSettingChange(key, value);
    });
    syncers.push((next) => {
      field.input.value = String(Math.round(next[key]));
    });
  };

  const bindSegment = (
    field: SegmentField,
    read: (next: Readonly<Settings>) => string,
    write: (value: string) => void,
  ): void => {
    for (const input of field.inputs) {
      on(input, 'change', () => {
        if (input.checked) write(input.value);
      });
    }
    syncers.push((next) => {
      const value = read(next);
      for (const input of field.inputs) input.checked = input.value === value;
    });
  };

  bindCheck(fSwapHands, 'swapHands');
  bindCheck(fInvertPitch, 'invertPitch');
  bindCheck(fInvertVolume, 'invertVolume');
  bindCheck(fVibrato, 'vibrato');
  bindCheck(fMirror, 'mirrorPreview');
  bindCheck(fLandmarks, 'showLandmarks');
  bindCheck(fReducedMotion, 'reducedMotion');
  bindSetting(fSensitivity, 'sensitivity');
  bindSetting(fSmoothing, 'smoothing');
  bindSetting(fMasterVolume, 'masterVolume', asPercent);
  bindNumber(fMinFreq, 'minFrequency');
  bindNumber(fMaxFreq, 'maxFrequency');
  bindPlacement(fScale, 'scale');
  bindPlacement(fRotationY, 'rotationY', asDegrees);
  bindPlacement(fRotationX, 'rotationX', asDegrees);
  bindSegment(
    fControlPoint,
    (next) => next.controlPoint,
    (value) => callbacks.onSettingChange('controlPoint', value as Settings['controlPoint']),
  );
  bindSegment(
    fCapture,
    (next) => String(next.captureHeight),
    (value) =>
      callbacks.onSettingChange('captureHeight', Number(value) as Settings['captureHeight']),
  );

  // --- wiring ----------------------------------------------------------------
  const disarmReset = (): void => {
    if (resetTimer !== null) clearTimeout(resetTimer);
    resetTimer = null;
    setText(resetBtn.label, 'Reset');
    resetBtn.button.removeAttribute('data-armed');
  };

  const toggleDrawer = (open: boolean): void => {
    drawerOpen = open;
    callbacks.onToggleSettings();
    refresh();
  };

  on(startBtn.button, 'click', () => callbacks.onStartInstrument());
  on(stopBtn.button, 'click', () => callbacks.onStopInstrument());
  on(muteBtn.button, 'click', () => callbacks.onToggleMute());
  on(switchBtn.button, 'click', () => callbacks.onSwitchCamera());
  on(repositionBtn.button, 'click', () => callbacks.onEnterPlacement());
  on(calibrateBtn.button, 'click', () => callbacks.onStartCalibration());
  on(swapBtn.button, 'click', () => callbacks.onSwapHands());
  on(settingsBtn.button, 'click', () => toggleDrawer(!drawerOpen));
  on(drawerClose.button, 'click', () => toggleDrawer(false));
  on(diagBtn.button, 'click', () => callbacks.onToggleDiagnostics());
  on(xrBtn.button, 'click', () => (caps.xrActive ? callbacks.onExitXr() : callbacks.onEnterXr()));
  on(placementDone.button, 'click', () => callbacks.onConfirmPlacement());
  on(placementReset.button, 'click', () => callbacks.onResetPlacement());
  on(calibAdvance.button, 'click', () => callbacks.onCalibrationAdvance());
  on(calibCancel.button, 'click', () => callbacks.onCalibrationCancel());
  on(enableCamera.button, 'click', () => callbacks.onRequestCamera());
  on(retryCamera.button, 'click', () => callbacks.onRequestCamera());
  on(retryError.button, 'click', () => callbacks.onRetry());
  // Destructive and one press away from a live performance, so it needs a confirmation.
  on(resetBtn.button, 'click', () => {
    if (resetTimer !== null) {
      disarmReset();
      callbacks.onResetAll();
      return;
    }
    setText(resetBtn.label, 'Confirm reset?');
    resetBtn.button.setAttribute('data-armed', 'true');
    resetTimer = window.setTimeout(disarmReset, RESET_ARM_MS);
  });

  // --- derived rendering (everything that is not per-frame) ------------------
  function refresh(): void {
    const panel = PANEL_FOR_STATE[state];
    const chromeVisible = CHROME_STATES.has(state);
    const copy = COPY[state];

    root.dataset['state'] = state;
    root.dataset['modelReady'] = String(caps.modelReady);
    root.classList.toggle('is-reduced-motion', settings.reducedMotion);
    stage.classList.toggle('is-placing', state === 'placement');

    setText(stateTitle, copy.title);
    setText(stateBody, copy.body);
    overlay.hidden = panel === null;
    introPanel.hidden = panel !== 'intro';
    loadingPanel.hidden = panel !== 'loading';
    permissionPanel.hidden = panel !== 'permission';
    errorPanel.hidden = panel !== 'error';
    if (panel === 'error') {
      // An unsupported camera is always retryable in place; a generic error follows its flag.
      const recoverable = state === 'cameraUnsupported' || (error?.recoverable ?? true);
      setText(errorMessage, error?.message ?? copy.body);
      setText(retryError.label, state === 'cameraUnsupported' ? 'Retry' : 'Try again');
      retryError.button.hidden = !recoverable;
      errorHint.hidden = recoverable;
    }

    readout.hidden = !chromeVisible;
    transport.hidden = !chromeVisible;
    hintBar.hidden = state !== 'placement';
    noHandsBadge.hidden = state !== 'noHands';
    calibration.hidden = state !== 'calibrating' && calibrationModel === null;
    diagnostics.hidden = !(chromeVisible && settings.showDiagnostics);
    drawer.hidden = !(chromeVisible && drawerOpen);

    startBtn.button.hidden = caps.audioRunning;
    stopBtn.button.hidden = !caps.audioRunning;
    switchBtn.button.disabled = !caps.canSwitchCamera;
    setText(muteBtn.label, settings.muted ? 'Unmute' : 'Mute');
    setPressed(muteBtn.button, settings.muted);
    setPressed(settingsBtn.button, drawerOpen);
    setPressed(diagBtn.button, settings.showDiagnostics);

    if (caps.xrAvailable) {
      if (!xrBtn.button.isConnected) transport.insertBefore(xrBtn.button, resetBtn.button);
      setText(xrBtn.label, caps.xrActive ? 'Exit AR' : 'Enter AR');
      setPressed(xrBtn.button, caps.xrActive);
    } else {
      xrBtn.button.remove();
    }
  }

  // --- per-frame cells -------------------------------------------------------
  const rNote = textCell(noteEl);
  const rCents = cell(centsEl, (v) => (v > 0 ? `+${v}` : String(v)));
  const rHz = cell(freqEl, formatHz);
  const rVolume = cell(volumeEl);
  const rHands = cell(handCountEl);
  const dRender = cell(dRenderFps);
  const dInfFps = cell(dInferenceFps);
  const dInfMs = cell(dInferenceMs, formatMs);
  const dHandCount = cell(dHands);
  const dTierText = textCell(dTier);
  const dModeText = textCell(dMode);
  const dTarget = cell(dTargetHz);
  const dLatencyMs = cell(dLatency, formatMs);
  const dDroppedCount = cell(dDropped);
  const cTitle = textCell(calibTitle);
  const cInstruction = textCell(calibInstruction);
  const cStep = textCell(calibStep);
  const cSamples = cell(calibSamples, (v) => `${v} samples`);
  let lastTune = Number.NaN;
  let lastLevel = -1;
  let lastPitchHand: boolean | null = null;
  let lastVolumeHand: boolean | null = null;
  let lastSounding: boolean | null = null;
  let lastWidth = -1;
  let lastHeight = -1;
  let lastProgress = -1;
  let lastCanAdvance: boolean | null = null;

  const surfaces: UiSurfaces = { root, video, canvas, stage };
  refresh();
  for (const sync of syncers) sync(settings);

  return {
    surfaces,

    setState(next: AppState, nextError: AppErrorInfo | null): void {
      state = next;
      error = nextError;
      refresh();
    },

    setSettings(next: Readonly<Settings>): void {
      settings = next;
      for (const sync of syncers) sync(next);
      refresh();
    },

    setCapabilities(next: Readonly<UiCapabilities>): void {
      caps = next;
      refresh();
    },

    /** Hot path: called every animation frame, so nothing is written unless it changed. */
    setReadout(next: Readonly<LiveReadout>): void {
      const cents = Math.round(clamp(next.cents, -50, 50));
      const volume = Math.round(clamp(next.volume, 0, 1) * 100);
      rNote(next.note);
      rCents(cents);
      rHz(Math.round(next.frequency * 10) / 10);
      rVolume(volume);
      rHands(next.handCount);
      if (cents !== lastTune) {
        lastTune = cents;
        tuner.style.setProperty('--tune', (cents / 50).toFixed(3));
      }
      if (volume !== lastLevel) {
        lastLevel = volume;
        meter.style.setProperty('--level', (volume / 100).toFixed(2));
      }
      if (next.pitchHandPresent !== lastPitchHand) {
        lastPitchHand = next.pitchHandPresent;
        pitchPill.classList.toggle('is-missing', !next.pitchHandPresent);
        pitchPill.dataset['present'] = String(next.pitchHandPresent);
      }
      if (next.volumeHandPresent !== lastVolumeHand) {
        lastVolumeHand = next.volumeHandPresent;
        volumePill.classList.toggle('is-missing', !next.volumeHandPresent);
        volumePill.dataset['present'] = String(next.volumeHandPresent);
      }
      if (next.sounding !== lastSounding) {
        lastSounding = next.sounding;
        readout.classList.toggle('is-sounding', next.sounding);
      }
    },

    setDiagnostics(next: Readonly<DiagnosticsSnapshot>): void {
      dRender(Math.round(next.renderFps));
      dInfFps(Math.round(next.inferenceFps));
      dInfMs(Math.round(next.inferenceMs * 10) / 10);
      dHandCount(next.handCount);
      dTierText(next.tier);
      dModeText(next.inferenceMode);
      dTarget(Math.round(next.targetInferenceHz));
      dLatencyMs(Math.round(next.audioLatencyMs * 10) / 10);
      dDroppedCount(next.droppedFrames);
      if (next.cameraWidth !== lastWidth || next.cameraHeight !== lastHeight) {
        lastWidth = next.cameraWidth;
        lastHeight = next.cameraHeight;
        dResolution.textContent = `${next.cameraWidth}x${next.cameraHeight}`;
      }
    },

    setCalibration(model: Readonly<CalibrationViewModel> | null): void {
      const wasVisible = !calibration.hidden;
      calibrationModel = model;
      const visible = model !== null || state === 'calibrating';
      if (visible !== wasVisible) calibration.hidden = !visible;
      if (model === null) return;

      cTitle(model.title);
      cInstruction(model.instruction);
      cStep(`Step ${Math.min(model.index + 1, model.total)} of ${model.total}`);
      cSamples(model.samples);
      const percent = Math.round(clamp(model.progress, 0, 1) * 100);
      if (percent !== lastProgress) {
        lastProgress = percent;
        calibProgress.style.setProperty('--progress', (percent / 100).toFixed(2));
        calibProgress.setAttribute('aria-valuenow', String(percent));
      }
      if (model.canAdvance !== lastCanAdvance) {
        lastCanAdvance = model.canAdvance;
        calibAdvance.button.disabled = !model.canAdvance;
      }
    },

    notify(message: string | null, tone: 'info' | 'warn' | 'error' = 'info'): void {
      if (toastTimer !== null) clearTimeout(toastTimer);
      toastTimer = null;
      if (message === null) {
        toast.hidden = true;
        toast.textContent = '';
        return;
      }
      toast.textContent = message;
      toast.dataset['tone'] = tone;
      toast.hidden = false;
      toastTimer = window.setTimeout(() => {
        toastTimer = null;
        toast.hidden = true;
        toast.textContent = '';
      }, TOAST_MS);
    },

    dispose(): void {
      for (const off of cleanups) off();
      cleanups.length = 0;
      if (resetTimer !== null) clearTimeout(resetTimer);
      if (toastTimer !== null) clearTimeout(toastTimer);
      resetTimer = null;
      toastTimer = null;
      root.remove();
    },
  };
}
