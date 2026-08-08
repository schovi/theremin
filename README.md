# Virtual Theremin

A browser-based augmented theremin. Point your camera at yourself, raise both hands, and play
a real theremin in the air — one hand controls pitch, the other controls volume.

A glowing **skeleton** is drawn over each hand, coloured and labelled with the job it is
doing, so you can always see what the instrument sees. Spreading the fingers of your pitch
hand opens up the **vibrato**; closing them into a fist flattens the note again.

Everything runs on-device: camera frames are processed locally by MediaPipe's hand landmarker
and never leave the browser. There is no server, no upload, and no microphone access.

---

## Quick start

```bash
npm install       # also fetches the MediaPipe WASM runtime + hand model into public/
npm run dev       # http://localhost:5173
```

Open the page, press **Enable camera**, place the instrument, then press **Start instrument**.
Audio only begins after that explicit gesture, as required by browser autoplay policies.

### All commands

| Command                           | What it does                                                         |
| --------------------------------- | -------------------------------------------------------------------- |
| `npm install`                     | Installs dependencies and runs `scripts/fetch-assets.mjs`            |
| `npm run assets`                  | Re-fetches the MediaPipe WASM runtime and `hand_landmarker.task`     |
| `npm run dev`                     | Vite dev server on port 5173                                         |
| `npm run build`                   | Type-checks the project, then produces a production build in `dist/` |
| `npm run preview`                 | Serves `dist/` on port 4173                                          |
| `npm run typecheck`               | `tsc -b` across the app and tooling projects                         |
| `npm run lint`                    | ESLint (typescript-eslint, type-aware)                               |
| `npm run format` / `format:check` | Prettier                                                             |
| `npm test`                        | Vitest unit suite                                                    |
| `npm run test:e2e`                | Playwright smoke suite (builds + previews automatically)             |
| `npm run test:e2e:install`        | One-time `playwright install chromium`                               |
| `npm run verify`                  | typecheck → lint → unit → build → e2e                                |

### Serving over HTTPS for phone testing

`getUserMedia` requires a secure context. `localhost` counts as secure; a phone on your LAN
does not. Use a tunnel (`cloudflared`, `ngrok`) or run Vite with a locally trusted certificate.

---

## Assets and privacy

`scripts/fetch-assets.mjs` runs on `postinstall` and populates two gitignored directories:

- `public/mediapipe-wasm/` — copied out of the installed `@mediapipe/tasks-vision` package.
  No network access needed.
- `public/models/hand_landmarker.task` — downloaded once (~7.8 MB) from Google's model
  storage.

Both are then served from the app's own origin, so the running application makes **no
third-party requests at all**. If the download fails, `npm install` still succeeds; the app
surfaces a recoverable "model could not be loaded" error with a retry, and `npm run assets`
retries the fetch. Two build-time overrides exist for operators who host the assets
elsewhere:

```
VITE_MEDIAPIPE_WASM_BASE=https://example.com/wasm/
VITE_HAND_MODEL_URL=https://example.com/hand_landmarker.task
```

The app requests **camera only** — never the microphone — and holds exactly one
`MediaStream` at a time, stopping every track before acquiring a new one.

---

## Capability tiers

The app uses progressive enhancement with capability detection (never browser sniffing).

### Tier 1 — camera-overlay mode (required, always available)

The mandatory and fully-supported mode. A live `<video>` fills the stage; a transparent
WebGL canvas renders the theremin on top with a perspective camera. The instrument is not
anchored to a reconstructed room — it is composited into the camera view, and you place it
yourself.

You can move it, scale it, yaw/tilt it, and reset it. Placement, calibration and every
setting persist in `localStorage`.

### Tier 2 — spatial AR (optional, lazily loaded)

When `navigator.xr` reports `immersive-ar`, an **Enter AR** control appears. It requests a
session with `hit-test`, `anchors`, `local-floor`, `dom-overlay` and `depth-sensing` as
_optional_ features, falling back through progressively smaller feature sets, then to none.
A reticle follows detected surfaces and a tap places the instrument, anchored via `XRAnchor`
when the runtime provides one.

**Hand tracking is deliberately not attempted inside an XR session.** MediaPipe needs raw
camera frames, which `immersive-ar` does not expose without the WebXR raw-camera-access
module. `supportsRawCameraAccessDuringXr()` detects that, and the app never presents a
non-playable AR session as the main experience — camera-overlay mode remains the instrument.

See [Known limitations](#known-limitations) for exactly what was and was not verified.

---

## How it works

### Coordinate pipeline

The single hardest correctness problem in this app is getting a landmark from MediaPipe's
image space to the same space as a projected 3D antenna. There is exactly one implementation
of that chain, in `src/camera/videoCoordinates.ts`, and nothing else is allowed to mirror or
rescale coordinates ad hoc:

```
MediaPipe normalized image coordinates   x,y in [0,1] of the raw frame
  -> rotation-corrected frame coordinates      device/sensor orientation
  -> displayed video coordinates               object-fit: cover crop + mirroring
  -> normalized screen coordinates             isotropic, origin centre, +y up
  -> theremin interaction coordinates          same space as projected antennas
```

**Screen space** is isotropic: `y` spans `[-0.5, +0.5]` and `x` spans `[-aspect/2, +aspect/2]`,
so a distance means the same number of on-screen pixels whether it is horizontal or vertical.

The scene camera is set up so that the world XY plane at `z = 0` _is_ screen space
(`CAMERA_DISTANCE = 0.5 / tan(fov/2)`, giving exactly 1.0 world unit of visible height).
Antenna anchors are projected with `Object3D.project(camera)` and converted through
`ndcToScreen`, so interaction distances automatically respect the theremin's placement,
scale and rotation.

Mirroring is applied _after_ the crop, in display space, which is where the user actually
sees it. Rear cameras are never mirrored. Every stage is a pure function and is unit tested,
including round-trips and the isotropy property.

### Hand identity

MediaPipe emits an unordered list per frame with no persistent identity, and its handedness
label is frequently wrong on a mirrored preview. `HandIdentityTracker` therefore:

1. converts landmarks into screen space,
2. matches detections to existing tracks by _predicted_ position — the last raw measurement
   plus velocity, deliberately not the filtered estimate, because the filter's lag is enough
   to mismatch two hands mid-crossing — solving the 2×2 assignment exactly. Two secondary
   cues break near-ties that position alone would decide by coin flip: a running **vote**
   over the model's handedness labels (never a single frame's label, which flips constantly
   on a mirrored preview) and the hand's apparent **size**. Both are weighted far below the
   distances hands normally keep from each other, so neither can outvote a clear positional
   match,
3. smooths every landmark, and each control point, with a One Euro filter,
4. coasts an unmatched track for 700 ms before retiring it.

### Which hand does what

Nothing disrupts playing more than pitch and volume swapping mid-note, so `ThereminController`
decides in three layers:

1. **Sticky.** A hand keeps its role for as long as the tracker keeps its identity. Crossing
   your hands, or losing one for a moment, changes nothing.
2. **Side, on re-acquisition.** A hand that appears with no history takes the role belonging
   to the side of the instrument it is on — measured as a projection onto the axis between
   the two antennas, not as "which antenna is nearest", which flips on tiny movements when a
   hand is roughly equidistant. Walking out of frame and back gives the same answer twice.
3. **A slow safety net.** If both hands are visibly on the wrong sides — more than a palm's
   width past each other — and stay there for 900 ms, the roles are exchanged and a toast
   says so. That recovers from a genuine tracking mix-up, or from raising your hands in the
   wrong order, without ever flickering: no crossing gesture lasts long enough to trip it.

A **Swap hands** control (or the <kbd>S</kbd> key) forces the opposite assignment for anyone
who wants it the other way round.

### Smoothing, grace and fades

Control points are filtered with a **One Euro filter** (velocity-aware: heavy filtering when
the hand is still, light filtering when it moves fast). The **Response** control maps to the
filter's cutoff — Quick, Balanced or Steady — and the exact number is still on the smoothing
slider under Advanced.

Two filter strengths run side by side. The control point drives the note and has to stay
responsive; the drawn skeleton and the openness reading only have to look steady, so they get
a softer cutoff. Nobody hears a fingertip arriving two frames late, but everybody sees it
shimmering.

When a hand disappears:

| Phase  | Duration | Behaviour                                                                     |
| ------ | -------- | ----------------------------------------------------------------------------- |
| Hold   | 160 ms   | The last control value is held exactly                                        |
| Fade   | 260 ms   | The control's envelope ramps to zero                                          |
| Silent | —        | Output is zero; the stored value is kept so a returning hand resumes smoothly |

Losing the **volume** hand fades the output to silence, as specified. Losing the **pitch**
hand also fades the output out — an instrument with no pitch control should not drone — but
the frequency itself is _frozen_, never jumped, so there is no audible pitch glitch. Re-
acquiring a hand ramps the envelope back up over ~90 ms rather than snapping.

### Audio

```
oscillator bank -> timbre mix -> low-pass filter -> amplitude gain
  -> compressor/limiter -> analyser -> master gain -> destination
```

- A custom `PeriodicWave` (strong fundamental, soft 2nd/3rd partials, a whisper of the 5th),
  a slightly detuned triangle for thickness, and a quiet sine an octave down for body.
- A vibrato LFO on every oscillator's `detune`. Depth is in **cents**, not Hz, so the wobble
  is the same musical interval at the bottom and the top of the range.
- Low-pass cutoff tracks the fundamental so the timbre stays consistent across the range.
- Oscillators start once and never stop while the instrument is active; all articulation is
  gain, so there are no restart clicks.
- Every parameter change uses `setTargetAtTime` or a short ramp — nothing is assigned raw
  per frame.
- Pitch is mapped exponentially: `f = min * (max/min) ** normalized`, default 110–1760 Hz.
- Volume uses a squared perceptual curve, a hard `MAX_OUTPUT_GAIN` ceiling, and a soft-knee
  limiter.
- The `AudioContext` is created only from the **Start instrument** gesture and is suspended
  whenever the page is hidden.

#### Vibrato

| Mode          | Depth                                                      |
| ------------- | ---------------------------------------------------------- |
| Off           | none — a pure, glassy tone                                 |
| Gentle        | a constant 42 % of the configured depth                    |
| Rich          | constant, full depth                                       |
| **Open hand** | follows the pitch hand: a fist is flat, an open hand sings |

Open hand is the default and the expressive one. Openness is measured as the mean distance
from the wrist to the four finger tips **divided by the hand's own palm length**, which is
what makes it independent of how far the player is from the camera — an absolute measurement
would read "closed" simply because somebody stepped back. It is filtered harder than
position, held through detection dropouts so a blink does not flatten a held note, and
applied through a time constant so opening a hand is heard as the vibrato blooming rather
than as steps. Speed (1–9 Hz) and full-scale depth (0–80 cents) live under Advanced.

### Performance

- Rendering runs on `requestAnimationFrame` at display refresh rate.
- Inference runs independently. Where `MediaStreamTrackProcessor` exists (Chromium), a
  **Web Worker** pulls `VideoFrame`s straight off the track and runs the landmarker there —
  the main thread does zero per-frame tracking work. Elsewhere the app falls back to
  `requestVideoFrameCallback` (or `requestAnimationFrame`) on the main thread, throttled so
  inference never runs once per rendered frame.
- Target is 20–30 inference updates per second. The budget **adapts**: sustained overruns
  drop the rate (down to 10 Hz), headroom raises it back.
- Capture resolution is user-selectable (360/480/720) and is the first thing to lower under
  load, before visual quality.
- Worker results cross the boundary as one flat `Float32Array` and are decoded into a
  preallocated pool, so no per-frame garbage is produced.
- Vectors, geometries and materials are reused throughout; the render path allocates nothing.
- No shadows, no environment maps, no post-processing.
- Three.js, the MediaPipe runtime and the WebXR code are all behind dynamic imports, so the
  intro screen — the only thing on screen before the user opts in to the camera — paints
  without waiting on any of them.

Turn on the **Diagnostics** panel (hidden by default) for render FPS, inference FPS,
inference duration, camera resolution, hand count, capability tier, inference mode, target
inference Hz, audio latency and dropped frames.

Initial download for the intro screen, gzipped:

| Chunk                                  | Gzipped | When it loads                                    |
| -------------------------------------- | ------- | ------------------------------------------------ |
| `index` + CSS                          | ~32 kB  | immediately                                      |
| `three`                                | ~130 kB | while the intro is on screen                     |
| `ThereminScene` + `SpatialPlacement`   | ~6 kB   | with Three.js                                    |
| `mediapipe`                            | ~44 kB  | worker only, or main thread on the fallback path |
| `WebXRCapabilities` / `WebXRPlacement` | ~4 kB   | only where `immersive-ar` exists                 |

#### The worker is production-only, by necessity

MediaPipe's WASM loader is a classic script that publishes its `ModuleFactory` as a global
via `importScripts`. A **module** worker has no `importScripts`, so the global never appears
and the runtime refuses to start with `ModuleFactory not set`. The production build therefore
emits classic (IIFE) workers (`worker.format` in `vite.config.ts`).

Vite's dev server always serves workers as ES modules — `workerType = isBuild ? … : "module"`
is hard-coded — so the worker path cannot work under `npm run dev`. Rather than spend several
seconds downloading the model into a worker that is guaranteed to fail, `shouldAttemptWorker()`
skips straight to the main-thread path in dev. Use `npm run preview` to exercise the real
worker path, or `?forceWorker` to watch it fail.

---

## Architecture

```
src/
  app/
    App.ts                  orchestrator: owns every subsystem, the render loop, lifecycle
    AppStateMachine.ts      explicit 11-state machine with a legal-transition table
    settings.ts             settings schema, sanitisation, observable localStorage store
    testHooks.ts            deterministic landmark injection for end-to-end tests
  camera/
    CameraController.ts     getUserMedia, facing modes, device switching, interruptions
    videoCoordinates.ts     the canonical coordinate pipeline (pure functions)
  tracking/
    HandTracker.ts          worker / main-thread inference scheduling and budget adaptation
    handTracker.worker.ts   worker entry: VideoFrame -> landmarks
    handTrackerProtocol.ts  worker message contract
    handLandmarkerSetup.ts  shared MediaPipe construction (GPU with CPU fallback)
    handFrameCodec.ts       compact zero-allocation wire format
    HandIdentityTracker.ts  stable identity + smoothing -> TrackedHand
    LandmarkSmoother.ts     One Euro filter
    syntheticHands.ts       generated landmark sequences for tests
    types.ts                shared vocabulary and coordinate-space documentation
  scene/
    ThereminScene.ts        renderer/scene/camera, screen-space camera convention
    ThereminModel.ts        procedural geometry: body, pitch antenna, volume loop
    InteractionZones.ts     influence rings, hand markers, hand -> antenna connectors
    LandmarkOverlay.ts      the hand skeleton: tapered bones, glowing joints, palm web
    SpatialPlacement.ts     placement maths (pure) + pointer/pinch/wheel gestures
  audio/
    ThereminAudioEngine.ts  Web Audio graph and parameter automation
    pitchMapping.ts         exponential pitch mapping, note naming
    volumeMapping.ts        perceptual volume curve, output ceiling
  interaction/
    ThereminController.ts   role assignment, distances, hold/fade envelopes
    CalibrationController.ts guided calibration state machine, robust ranges
  diagnostics/
    PerformanceMonitor.ts   allocation-free frame accounting
  ui/
    UiShell.ts, dom.ts, styles.css, uiTypes.ts
  xr/
    WebXRCapabilities.ts    capability detection (never browser sniffing)
    WebXRPlacement.ts       immersive-ar session, hit test, anchors
  tests/
    unit/                   Vitest
    e2e/                    Playwright
```

**Concepts kept strictly separate:** camera acquisition, landmark inference, hand identity,
coordinate conversion, signal smoothing, control mapping, audio synthesis, 3D rendering,
WebXR placement, UI state. The UI is a pure projection of view models declared in
`ui/uiTypes.ts`; it never reads app internals and never mutates settings directly.

### State model

`AppStateMachine` has one enum and a legal-transition table — there are no scattered booleans
for "camera ready" / "model loaded" / "xr active", so impossible combinations cannot be
represented.

```
intro → requestingCamera → loadingModel → placement → calibrating → ready ⇄ playing ⇄ noHands
                ↓                ↓
        permissionDenied     error
        cameraUnsupported
```

---

## Controls

The transport is two rows deep. The four things a player reaches for mid-performance are
always visible; everything else is behind **More**, one press away. A row of eleven equal
buttons is a menu, not an instrument.

| Row     | Control                 | Effect                                                                                              |
| ------- | ----------------------- | --------------------------------------------------------------------------------------------------- |
| Primary | Start / Stop instrument | Creates or suspends the `AudioContext`                                                              |
| Primary | Mute                    | Master mute, ramped so it never clicks                                                              |
| Primary | Swap hands              | Forces the opposite pitch/volume assignment                                                         |
| Primary | Settings                | Opens the drawer (below)                                                                            |
| More    | Switch camera           | Front ↔ rear, when more than one camera exists                                                      |
| More    | Reposition              | Enters placement: drag to move, pinch/scroll to scale, two-finger twist to yaw, shift+wheel to tilt |
| More    | Calibrate               | Guided near/far sweep for each hand                                                                 |
| More    | Diagnostics             | Toggles the performance panel                                                                       |
| More    | Enter AR                | Immersive AR, where the device supports it                                                          |
| More    | Reset                   | Restores all defaults (two-press confirm)                                                           |

Playing needs both hands in the air, so the transport is also reachable without aiming at
anything. Every shortcut is a single unmodified key, ignored while a form control has focus:

| Key              | Action       |
| ---------------- | ------------ |
| <kbd>Space</kbd> | Start / stop |
| <kbd>M</kbd>     | Mute         |
| <kbd>S</kbd>     | Swap hands   |
| <kbd>C</kbd>     | Calibrate    |
| <kbd>D</kbd>     | Diagnostics  |
| <kbd>Esc</kbd>   | Close panels |

### Settings

The drawer opens on plain language and three or four choices wide; nothing has been removed
from the app, it has been sorted into "what you change while learning" and "what you change
once".

| Group        | Controls                                                                                                                                                                              |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sound        | Volume; Vibrato (Off / Gentle / Rich / Open hand); Pitch range (Warm / Classic / Wide / Bright)                                                                                       |
| Playing      | Response (Quick / Balanced / Steady); Movement range; Swap pitch and volume hands                                                                                                     |
| View         | Show hand skeleton; Mirror preview; Reduced motion                                                                                                                                    |
| **Advanced** | Invert pitch/volume, control point (palm or index fingertip), exact smoothing, exact min/max frequency, vibrato speed and depth, capture resolution, diagnostics, placement fine-tune |

Every named preset writes the same underlying numbers the advanced controls expose, and the
pitch-range hint always spells out the Hz it chose, so the two tiers never disagree.

### On-screen feedback

- The **hand skeleton** is drawn over the camera image in the colour of the control that hand
  is driving — warm for pitch, cyan for volume, neutral for a hand doing neither. A hand
  being coasted through a detection dropout fades rather than vanishing.
- A **Pitch** / **Volume** label is pinned above each hand that is driving a control. This is
  the whole answer to "which hand is doing what": if the instrument has guessed wrong, the
  mistake is visible immediately and Swap hands fixes it.
- The readout shows the note, cents off, frequency, output level, and — in Open hand mode —
  a live vibrato meter, so the gesture is visibly registering before it is audible.

### Calibration

Five steps: show both hands → confirm the role assignment → sweep the pitch hand near-to-far
→ sweep the volume hand → done. Ranges are taken from the **5th/95th percentiles** of the
collected samples, so a hand leaving frame cannot stretch the range, and a minimum span is
enforced. Calibration is entirely optional — the shipped defaults are playable — and can be
repeated at any time.

---

## Error handling

Handled explicitly, each with its own recovery affordance:

- camera permission denied → dedicated state with re-grant instructions and retry
- camera unavailable / in use by another app
- requested facing mode unavailable → automatic retry without the constraint
- camera stream interrupted (`ended` / `mute` on the track)
- model download failure → recoverable error, retry without reloading
- WebAssembly initialisation failure → GPU delegate falls back to CPU first
- WebGL unavailable or context lost
- WebXR unavailable → the control is simply not rendered
- WebXR session rejected → three-step optional-feature fallback, then a warning toast; the
  app stays in camera-overlay mode
- audio context suspended → resumable from any later gesture
- page backgrounded → audio suspended, inference paused, render loop stopped, settings
  flushed; all resumed safely on return
- orientation change and resize → geometry re-measured on the next frame

`dispose()` stops every media track, closes the worker and the `AudioContext`, and disposes
all Three.js geometries and materials.

---

## Testing

```bash
npm test                    # unit
npm run test:e2e:install    # once
npm run test:e2e            # smoke
npm run verify              # everything
```

**Unit tests (Vitest, jsdom)** cover the pure logic: the coordinate pipeline (cover/contain
fitting, mirroring order, rotation, round-trips, isotropy, degenerate inputs), pitch mapping
(including that it really is exponential), volume mapping and the output ceiling, calibration
range normalisation and outlier rejection, hand assignment and crossing/dropout identity,
role re-acquisition and the wrong-sides safety net, hand openness and the vibrato modes,
the hand-loss grace period and fade monotonicity, One Euro smoothing (including that the
drawn skeleton really is filtered harder than the control point), settings sanitisation,
migration from the v3 payload and persistence, the state machine's legal-transition table,
the worker wire format, and audio-safe fallback states. Control behaviour is driven by
**generated landmark sequences** (`src/tracking/syntheticHands.ts` +
`src/tests/helpers/handSequences.ts`, which can curl a hand into a fist) so no camera is
needed.

**End-to-end tests (Playwright, Chromium)** run against the production build with a fake
capture device. They verify that the app loads, the intro and privacy copy appear,
permission-denied behaves correctly, a mocked landmark source reaches the ready state, the
pitch and volume readouts respond to mocked hand movement, the hand labels appear on the
right hands, opening the pitch hand widens the vibrato, the settings drawer opens on
plain-language controls with the numbers one level down, and the keyboard shortcuts drive
the transport without stealing keystrokes from form fields. Landmarks are injected
through `window.__theremin`, a small namespaced hook that substitutes only the landmark
_source_ — coordinate conversion, identity, smoothing, mapping and audio all run exactly as
in production.

Loading the app with `?mock=1` skips MediaPipe entirely and accepts injected frames. This is
what the e2e suite uses; it is also handy for working on the scene, the mapping or the UI
without a camera pointed at you.

If your environment ships its own Chromium instead of Playwright's managed build:

```bash
PLAYWRIGHT_CHROMIUM_EXECUTABLE=/path/to/chrome npm run test:e2e
```

### What was actually verified

Everything below was run in this repository, not assumed:

| Check                                        | Result                                                                                                                  |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `npm run typecheck` (3 TS projects, strict)  | clean                                                                                                                   |
| `npm run lint`                               | clean                                                                                                                   |
| `npm run format:check`                       | clean                                                                                                                   |
| `npm test`                                   | 11 files, 171 tests, all passing                                                                                        |
| `npm run build`                              | succeeds                                                                                                                |
| `npm run test:e2e`                           | 13 tests, all passing                                                                                                   |
| Real MediaPipe pipeline, production build    | model loads, classic worker starts, `MediaStreamTrackProcessor` frames flow, inference returns results (`mode: worker`) |
| Real MediaPipe pipeline, dev server          | model loads, `mode: main-thread` via `requestVideoFrameCallback`                                                        |
| Zero console errors and zero failed requests | confirmed in both                                                                                                       |

Tested in **headless Chromium 1194 on Linux with SwiftShader** (software WebGL). Under
software rendering the numbers are not representative — the first inference took ~13 s to
warm the graph and steady-state inference ~800 ms, against 5–15 ms on real GPU hardware — but
they confirm the whole chain runs. The performance targets in the brief (30+ visual FPS,
20+ hand updates/second) were **not** measured on a real phone or a GPU-backed desktop; no
such device was available.

**Hand _detection_ was not exercised against real hands.** The fake capture device renders a
synthetic test pattern containing no hands, so the landmarker correctly returns zero
detections. Everything downstream of the landmarker — coordinate conversion, identity,
smoothing, mapping, audio, visuals — is covered by the unit and e2e suites using generated
landmark sequences.

---

## Browser requirements

| Feature          | Requirement                                                            |
| ---------------- | ---------------------------------------------------------------------- |
| Camera           | `getUserMedia` over a secure context (HTTPS or `localhost`)            |
| Rendering        | WebGL or WebGL2                                                        |
| Inference        | WebAssembly (SIMD used when available)                                 |
| Audio            | Web Audio API                                                          |
| Worker inference | `MediaStreamTrackProcessor` + transferable `ReadableStream` (Chromium) |
| Spatial AR       | `navigator.xr` with `immersive-ar`                                     |

Without the worker prerequisites the app runs inference on the main thread; without WebXR it
runs in camera-overlay mode. Neither is presented as an error.

---

## Known limitations

- **MediaPipe `z` is not room depth.** It is a hand-relative value in roughly the same scale
  as `x`. The app treats control distances as _screen-space_ distances to the projected
  antennas and never pretends otherwise. Moving your hand directly toward the camera
  therefore changes pitch only as much as its apparent screen position changes.
- **Two hands maximum**, by configuration. A third detection is ignored.
- Very bright backlighting, motion blur and low light degrade detection; the app fades to
  silence rather than producing noise.
- The worker inference path is Chromium-only today. Firefox has neither
  `MediaStreamTrackProcessor` nor `requestVideoFrameCallback`, so it takes the
  `requestAnimationFrame` fallback and will see lower inference rates.
- Because rendering is 60 Hz and inference is 20–30 Hz, hand markers update at the inference
  rate. No predictive extrapolation is applied, deliberately: it would add overshoot to a
  latency-sensitive control.
- No marker-based tracking mode (AprilTag / MindAR / AR.js) was added. It was optional and
  secondary, and the camera-overlay mode was prioritised.
- **Spatial AR is implemented but unverified.** There is no WebXR device in headless
  Chromium, so `requestSession`, the optional-feature fallback ladder, hit testing, the
  reticle, anchor creation and per-frame anchor pose tracking have never been executed
  against a real runtime. The code is defensive — every WebXR call is wrapped, failures
  report a typed error and return to camera-overlay mode — but treat the feature as untested.
  `AR_WORLD_SCALE` in particular is a reasoned guess that needs eyeballing against real
  furniture.
- MediaPipe logs `Using NORM_RECT without IMAGE_DIMENSIONS…` for non-square input. It comes
  from inside the library and is not actionable from the host application.
- `frequencyToNote` at an exact quarter-tone rounds up: 440 × 2^(0.5/12) reads as `A#4` at
  −50 cents rather than `A4` at +50. Both describe the same pitch.

---

## License

MIT.
