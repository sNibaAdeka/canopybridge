// IRON ECHO in the browser: menu -> loading -> bout. The rules (timing, hits, bot, knockdowns, judges) are the real
// C++ core; this file wires input, the core, animation, effects, sound, HUD and the camera.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { loadCore } from './core.js';
import { RobotRig } from './rig.js';
import { FighterAnimator } from './anim.js';
import { createRenderer, applyVenue, buildRing, buildLights, HeavyBag, updateRingOcclusion } from './arena.js';
import { Sparks, Shake } from './fx.js';
import { Sound } from './audio.js';
import { ManualInput } from './input.js';
import { Hud } from './hud.js';
import { Tutorial, TUTORIAL_KEY, resultTip } from './tutorial.js';
import { LADDER, LadderProgress } from './ladder.js';

const NAMES = ['FORGE 07', 'EMBER 13'];
const PHASE_LABEL = { WaitingForPlayer: 'GET READY', Paused: 'PAUSED' };
const $ = (s) => document.querySelector(s);

const TOUCH = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
// Easy first: new players lose ~94% on Normal. fsStart: "ENTER THE RING" also goes full screen (desktop yes, phones no)
const settings = { level: 0, mode: 'bout', quality: 'high', control: 'keys', tracking: 'full', camera2: 'off', shareVideo: true, fsStart: !TOUCH, stance: 'orthodox',
  effects: globalThis.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches ? 'calm' : 'full' };
try {
  Object.assign(settings, JSON.parse(localStorage.getItem('ironecho.settings') || '{}'));
} catch { /* storage unavailable: defaults */ }
// 1.10: "Opponent" = the ladder (level -1: the next of six opponents) unless the player picks a fixed level; once for everybody
if (!settings.ladderDefault) { settings.ladderDefault = 1; settings.level = -1; }
const PAGE_QUERY = new URLSearchParams(location.search);
const LAB = PAGE_QUERY.has('lab'); // ?lab=1: the experimental second camera
if (!LAB) settings.camera2 = 'off';
const pageStore = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};
const saveSettings = () => { try { localStorage.setItem('ironecho.settings', JSON.stringify(settings)); } catch { /* ignore */ } };

const assetUrl = (name) => (globalThis.IRONECHO_ASSETS && globalThis.IRONECHO_ASSETS[name]) || `assets/${name}`;

const app = {
  core: null, renderer: null, scene: null, camera: null, rigs: null, anim: null, bag: null, ring: null,
  sparks: null, shake: new Shake(), sound: new Sound(), hud: new Hud(), input: null, cameraInput: null,
  state: 'menu', training: false, lastPhase: '', resultsShown: false, resultTimer: 0, hitStop: 0, intro: 0,
  camPos: new THREE.Vector3(-4.5, 2.6, 2.6), camLook: new THREE.Vector3(0, 1.3, 0), loaded: false,
};

// ---------------------------------------------------------------- anonymous statistics (telemetry.js; Settings switch #tele)
const PAGE_DEPS = globalThis.IRONECHO_DEPS || {};
const tele = typeof Telemetry !== 'undefined'
  ? new Telemetry({ version: PAGE_DEPS.version || '', endpoint: PAGE_DEPS.eventsApi || '', force: !!globalThis.IRONECHO_FORCE_TELEMETRY }) : null;
const track = (type, props) => { if (tele) tele.track(type, props); };
if (tele) {
  tele.start();
  track('page_open', { lang: (navigator.language || '').slice(0, 5), standalone: !!PAGE_DEPS.glb, touch: 'ontouchstart' in window });
}
// frame-rate samples during a bout, one event every 30 s
const fpsStats = { frames: 0, time: 0, worst: 0, slow: 0, last: 0 };
function sampleFps(raw) {
  if (app.state !== 'playing' || document.hidden || raw > 0.5) return;
  fpsStats.frames++;
  fpsStats.time += raw;
  fpsStats.worst = Math.max(fpsStats.worst, raw);
  if (raw > 1 / 30) fpsStats.slow++;
  if (fpsStats.time < 30) return;
  track('fps_sample', { avg: fpsStats.frames / fpsStats.time, worstMs: fpsStats.worst * 1000, slowShare: fpsStats.slow / fpsStats.frames,
    scale: resScale, tier: settings.quality, control: app.cameraInput && app.cameraInput.active ? 'camera' : 'keys', dpr: window.devicePixelRatio || 1 });
  fpsStats.frames = fpsStats.time = fpsStats.worst = fpsStats.slow = 0;
}

app.viewSlot = 0;   // whose back the camera is behind: 0 = the first fighter (always, except as the guest of an online duel)
app.versus = null;  // online duel: { room, slot, lock, ctl }
const meKey = () => (app.viewSlot === 1 ? 'opponent' : 'player');

// ---------------------------------------------------------------- loading
function progress(fraction, label) {
  $('#load-fill').style.width = `${Math.round(fraction * 100)}%`;
  if (label) $('#load-label').textContent = label;
  const note = $('#menu-load');
  if (note) {
    note.hidden = fraction >= 1;
    note.textContent = `Loading arena… ${Math.round(fraction * 100)}%`;
  }
}

// The arena loads as soon as the page opens, behind the menu; "Enter the ring" waits for it only if it is not ready yet.
let worldPromise = null;
function ensureWorld() {
  if (!worldPromise) {
    worldPromise = buildWorld().catch((err) => { worldPromise = null; throw err; });
  }
  return worldPromise;
}

async function loadAssets() {
  const texLoader = new THREE.TextureLoader();
  const gltfLoader = new GLTFLoader();
  // Robots come meshopt-compressed (~5x smaller) when this browser runs WebAssembly; otherwise the plain GLBs.
  let decoder = globalThis.IRONECHO_MESHOPT || null;
  if (!decoder && app.core.kind === 'WebAssembly') {
    try {
      const mod = await import('three/addons/libs/meshopt_decoder.module.js');
      await mod.MeshoptDecoder.ready;
      decoder = mod.MeshoptDecoder;
    } catch (err) {
      console.warn('[assets] meshopt decoder unavailable, loading uncompressed robots', err);
    }
  }
  if (decoder) gltfLoader.setMeshoptDecoder(decoder);
  // The artifact host serves no .glb: the site ships each GLB base64-wrapped in JSON ({"glb": "..."}).
  const loadGlb = async (name) => {
    if (globalThis.IRONECHO_ASSETS && globalThis.IRONECHO_ASSETS[name]) return gltfLoader.loadAsync(globalThis.IRONECHO_ASSETS[name]);
    if (globalThis.IRONECHO_DEPS && globalThis.IRONECHO_DEPS.glb === 'plain') return gltfLoader.loadAsync(`assets/${name}`);
    const res = await fetch(`assets/${name}.json`);
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
    const b64 = (await res.json()).glb;
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return gltfLoader.parseAsync(bytes.buffer, '');
  };
  const glbName = (livery) => (decoder ? `IE1_${livery}.mo.glb` : `IE1_${livery}.glb`);
  const jobs = [];
  let done = 0;
  const track = (p) => p.then((v) => { done++; progress(done / jobs.length); return v; });
  const tex = (name, { srgb = true, flipY = true } = {}) => track(texLoader.loadAsync(assetUrl(name)).then((t) => {
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.flipY = flipY;
    t.anisotropy = 8;
    return t;
  }));
  const robot = (livery) => ({
    gltf: track(loadGlb(glbName(livery))),
    map: tex(`T_IE1_${livery}_BaseColor.jpg`, { flipY: false }),
    normalMap: tex(`T_IE1_${livery}_Normal.jpg`, { srgb: false, flipY: false }),
    orm: tex(`T_IE1_${livery}_ORM.jpg`, { srgb: false, flipY: false }),
    emissiveMap: tex(`T_IE1_${livery}_Emissive.jpg`, { flipY: false }),
  });
  const forge = robot('Forge');
  const ember = robot('Ember');
  const forge2 = track(loadGlb(glbName('Forge'))); // the ladder's opponents on the sparring frame need a skeleton of their own
  const pano = tex('T_Venue_Pano.jpg');
  const canvas = tex('T_Ring_Canvas.jpg');
  for (const r of [forge, ember]) jobs.push(...Object.values(r));
  jobs.push(pano, canvas, forge2);
  const resolve = async (r) => Object.fromEntries(await Promise.all(Object.entries(r).map(async ([k, v]) => [k, await v])));
  return { forge: await resolve(forge), ember: await resolve(ember), forge2: await forge2, pano: await pano, canvas: await canvas };
}

async function buildWorld() {
  progress(0.02, 'Starting game engine…');
  if (!document.createElement('canvas').getContext('webgl2')) {
    throw new Error('your browser or GPU does not support WebGL 2. Update Chrome or Edge and your graphics driver, and enable hardware acceleration in your browser settings');
  }
  app.core = await loadCore();
  progress(0.05, 'Loading robots and arena…');
  const assets = await loadAssets();
  progress(1, 'Building scene…');

  const canvasEl = $('#view');
  app.renderer = createRenderer(canvasEl, settings.quality);
  app.scene = new THREE.Scene();
  app.camera = new THREE.PerspectiveCamera(46, 1, 0.05, 200);
  applyVenue(app.renderer, app.scene, assets.pano);
  app.ring = buildRing(assets.canvas);
  app.scene.add(app.ring);
  app.lights = buildLights(app.scene, settings.quality);
  app.builtQuality = settings.quality;

  const mk = (a, name) => new RobotRig(a.gltf, { map: a.map, normalMap: a.normalMap, orm: a.orm, emissiveMap: a.emissiveMap }, { name });
  const player = mk(assets.forge, 'Forge');
  const opponent = mk(assets.ember, 'Ember');
  const opponentForge = mk({ ...assets.forge, gltf: assets.forge2 }, 'Forge-opponent');
  opponentForge.root.position.x = 0.24; // as the loop below places the other two (fall pivot behind the heels)
  app.rigs = { player, opponent };
  app.oppRigs = { ember: opponent, forge: opponentForge };
  app.holders = {};
  for (const [key, rig] of Object.entries(app.rigs)) {
    const face = new THREE.Group();
    const tilt = new THREE.Group();
    tilt.position.x = -0.24; // fall pivot behind the heels
    rig.root.position.x = 0.24;
    tilt.add(rig.root);
    face.add(tilt);
    face.rotation.y = key === 'opponent' ? Math.PI : 0;
    app.scene.add(face);
    app.holders[key] = { face, tilt };
  }
  app.anim = {
    player: new FighterAnimator(player, { isBot: false, seed: 1 }),
    opponent: new FighterAnimator(opponent, { isBot: true, seed: 2 }),
  };
  app.oppAnims = { ember: app.anim.opponent, forge: new FighterAnimator(opponentForge, { isBot: true, seed: 3 }) };
  app.bag = new HeavyBag();
  app.scene.add(app.bag.group);
  app.sparks = new Sparks(app.scene);
  app.input = new ManualInput($('#stage'));
  app.input.bindTouch($('#pad'));
  app.input.onPause = togglePause;
  window.addEventListener('resize', resize);
  resize();
  app.loaded = true;
  // 1.11: the camera's files load into the cache while the menu is up (the big button is the camera); see prefetchPoseFiles
  setTimeout(() => {
    if (!CAMERA_READY || typeof prefetchPoseFiles === 'undefined' || app.state !== 'menu' || app.cameraInput || app.cameraWanted) return;
    prefetchPoseFiles(settings.tracking).then((r) => track('camera_step', { step: 'prefetch', ...r })).catch(() => {});
  }, 2500);
  if (tele) {
    try {
      const gl = app.renderer.getContext();
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      tele.setGpu(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    } catch { /* no renderer string */ }
    track('game_loaded', { ms: performance.now(), cores: navigator.hardwareConcurrency || 0 });
  }
}

// Graphics quality: pixel-ratio cap and shadowed spots; switchable live from the menu.
const PIXEL_CAP = { high: 2, low: 1.25 };
let resScale = 1; // adaptive resolution (0.6..1), lowered when the frame rate drops
function applyPixelRatio() {
  const ratio = Math.min(window.devicePixelRatio || 1, PIXEL_CAP[settings.quality] || 1.25) * resScale;
  if (Math.abs(app.renderer.getPixelRatio() - ratio) > 0.01) app.renderer.setPixelRatio(ratio);
}
function applyQuality() {
  if (!app.loaded) return;
  app.scene.remove(app.lights);
  app.lights.traverse((o) => { if (o.shadow && o.shadow.map) o.shadow.map.dispose(); });
  app.lights = buildLights(app.scene, settings.quality);
  app.builtQuality = settings.quality;
  resScale = 1;
  applyPixelRatio();
  resize();
}
// Keep the fight above ~50 fps on weak GPUs: every 2 s compare the mean frame time and step the resolution.
const perf = { sum: 0, n: 0 };
function adaptResolution(dt) {
  if (app.state !== 'playing' || document.hidden) { perf.sum = perf.n = 0; return; }
  perf.sum += dt;
  perf.n++;
  if (perf.sum < 2 || perf.n < 8) return;
  const fps = perf.n / perf.sum;
  perf.sum = perf.n = 0;
  const before = resScale;
  if (fps < 48 && resScale > 0.6) resScale = Math.max(0.6, resScale - (fps < 30 ? 0.2 : 0.1));
  else if (fps > 58 && resScale < 1) resScale = Math.min(1, resScale + 0.05);
  if (resScale !== before) { applyPixelRatio(); resize(); }
  // With the camera on, the pose detector shares the graphics card with the game. When even the lowest resolution cannot hold 40 fps,
  // the shadow-heavy 'high' graphics step down to 'low' (once; the menu shows it and can put it back).
  if (resScale <= 0.61 && fps < 40 && settings.quality === 'high' && app.cameraInput && app.cameraInput.active) lowerGraphicsForCamera(fps);
}

function lowerGraphicsForCamera(fps) {
  settings.quality = 'low';
  saveSettings();
  for (const b of document.querySelectorAll('[data-group="quality"] button')) b.classList.toggle('sel', b.dataset.value === 'low');
  applyQuality();
  app.hud.banner('GRAPHICS: LOW', `The camera and game share your GPU (previously ${Math.round(fps)} fps). You can restore this in the menu.`, 4, 'warn');
}

function resize() {
  if (!app.renderer) return;
  const w = window.innerWidth;
  const h = window.innerHeight;
  app.renderer.setSize(w, h, false);
  app.camera.aspect = w / h;
  // A fight is wide: the two robots take about 2.6 m across. A portrait phone shows a quarter of a landscape screen's width, so there the
  // lens is wider and the camera stands further back and more behind the player's shoulder (1.9): both robots whole, none cut by the edge.
  app.narrow = Math.max(0, Math.min(1, (1.25 - w / h) / 0.75)); // 0 from 5:4 and wider, 1 at 1:2
  app.baseFov = 46 + 20 * app.narrow;
  app.camera.fov = app.baseFov;
  app.camera.updateProjectionMatrix();
  measureMenuEdge();
}
function measureMenuEdge() {
  const m = $('#menu');
  if (!m || m.hidden) return;
  const w = Math.max(1, window.innerWidth);
  app.menuEdge = Math.min(0.6, m.getBoundingClientRect().right / w);
  const plate = $('#menu-foe');
  const pr = plate && plate.offsetParent ? plate.getBoundingClientRect() : null;
  app.menuPlate = pr && pr.width ? Math.max(app.menuEdge + 0.2, pr.left / w) : 1; // the robot stands between the sidebar and the plate
}

// ---------------------------------------------------------------- flow
// cfg: { mode: 'bout' | 'short' | 'training', level } for this bout only (the tutorial, "a stronger opponent"); the menu's settings otherwise.
// A rematch repeats the last bout's cfg.
function startBout(versus, cfg) {
  const online = versus && versus.seed !== undefined ? versus : null; // (click handlers pass an Event: not a match)
  if (app.versus && !online) { app.versus.ctl |= 4; return; } // a rematch in an online duel goes through the lockstep
  if (app.builtQuality !== settings.quality) applyQuality(); // changed while the arena was still loading
  app.vis = null; // a new bout: the fighters start where the rules put them, no slide from the old positions
  const bout = { mode: (cfg && cfg.mode) || settings.mode, level: cfg && cfg.level !== undefined ? cfg.level : settings.level, tutorial: !!(cfg && cfg.tutorial) };
  // the ladder (level -1): the rung given, else the next one (or the beaten one picked in the menu); training has no opponent
  bout.rung = !online && bout.level < 0 && bout.mode !== 'training' ? (cfg && Number.isInteger(cfg.rung) ? cfg.rung : career.current()) : -1;
  const foe = bout.rung >= 0 ? LADDER[bout.rung] : null;
  useOpponent(foe);
  if (!bout.tutorial) endTutorial(); // a bout that is not the tutorial's own ends it
  app.boutCfg = bout;
  const mode = bout.mode === 'training' ? 1 : 0;
  app.training = !online && mode === 1;
  ratingAbandon(); // the previous bout was left half way: that is a loss
  const roundSeconds = online ? online.roundSeconds : bout.mode === 'short' ? 45 : 0;
  app.roundLength = roundSeconds || 90;
  const seed = online ? online.seed : (Date.now() % 100000) + 1;
  if (online) app.core.init({ mode: 2, level: 1, seed, rounds: 0, roundSeconds });
  else app.core.init({ mode, level: foe ? foe.level : Math.max(0, bout.level), seed, rounds: 0, roundSeconds, rung: bout.rung });
  ratingBegin(online, mode, seed, roundSeconds);
  app.boutStartedAt = performance.now();
  app.firstPunchSent = false;
  app.boutStats = { taken: { straight: 0, hook: 0, upper: 0, body: 0, kick: 0, elbow: 0, knee: 0 }, counters: 0, whiffs: 0, smothered: 0, gassed: 0 };
  track('bout_start', { mode: online ? 'online' : bout.tutorial ? 'tutorial' : bout.mode, level: bout.level, rung: bout.rung, online: !!online,
    control: settings.control === 'camera' || settings.control === 'phone' ? 'camera' : (TOUCH ? 'touch' : 'keys') });
  app.anim.opponent.isBot = !online; // a human opponent winds up like a human
  app.hud.setNames(online ? (app.viewSlot === 0 ? `${NAMES[0]} · YOU` : NAMES[0]) : NAMES[0],
    online ? (app.viewSlot === 1 ? `${NAMES[1]} · YOU` : NAMES[1]) : (app.training ? 'PUNCHING BAG' : foe ? `${foe.name} · ${bout.rung + 1}/${LADDER.length}`
      : `${NAMES[1]} · ${['EASY', 'NORMAL', 'HARD'][Math.max(0, bout.level)]}`));
  showVsCard(foe ? bout.rung : -1);
  app.hud.resetTrail('p');
  app.hud.resetTrail('o');
  app.hud.hideResults();
  app.anim.player.outcome = app.anim.opponent.outcome = '';
  app.resultsShown = false;
  app.resultTimer = 0;
  app.lastPhase = '';
  app.intro = 3.2;
  resetStage();
  app.holders.player.face.visible = true; // the menu's showcase hides the player's robot
  app.menuFoeShown = undefined;
  app.rigs.opponent.root.visible = !app.training;
  app.bag.group.visible = app.training;
  app.state = 'playing';
  app.input.enabled = true;
  $('#menu').hidden = true;
  $('#pause').hidden = true;
  app.hud.show(true);
  const camSource = settings.control === 'phone' ? 'phone' : 'webcam';
  const useCamera = (settings.control === 'camera' || settings.control === 'phone') && typeof CameraInput !== 'undefined';
  // second camera (web only): a phone next to the webcam, or two phones instead of it. The phone's video reaches the page 0.2-0.5 s after
  // it was filmed, so every moment of the output that waits for it is a delay added to every punch: by default the wait is short (0.05 s,
  // the phone is merged only when its frames are that fresh); '-precise' (the old 0.18 s default) waits longer for a better merge.
  const second = settings.control === 'camera' && globalThis.IRONECHO_DEPS && globalThis.IRONECHO_DEPS.phonePage ? settings.camera2.replace(/-(fast|precise)$/, '') : 'off';
  const secondWait = settings.camera2.endsWith('-precise') ? 0.18 : 0.05;
  const cameraKey = `${camSource}|${second}|${secondWait}`;
  if (app.cameraInput && (!useCamera || app.cameraInput.key !== cameraKey || app.cameraInput.model !== settings.tracking)) {
    app.cameraInput.stop();
    app.cameraInput = null;
  }
  $('#help').hidden = useCamera || TOUCH; // the touch pad is its own legend
  $('#help').classList.remove('dim');
  app.helpTime = 0;
  $('#pad').hidden = useCamera || !TOUCH;
  document.body.classList.toggle('pad-on', !$('#pad').hidden); // the pause button moves out from under the punch buttons
  app.cameraWanted = useCamera; // until the camera is up (permission, model, second phone) the fight must wait, not run on the keyboard
  if (useCamera && !app.cameraInput) {
    app.cameraInput = new CameraInput(camSource, { model: settings.tracking, second, wait: secondWait, onEvent: track, handsOnly: true, southpaw: southpaw() });
    app.cameraInput.key = cameraKey;
    app.cameraInput.start().catch((err) => {
      console.error(err);
      app.cameraInput.stop();
      app.cameraInput = null;
      app.cameraWanted = false;
      const msg = String(err && err.name ? err.name : err);
      track('camera_fail', { reason: /NotAllowed|Permission/i.test(msg) ? 'denied' : /NotReadable|TrackStart/i.test(msg) ? 'busy' : /NotFound|Overconstrained/i.test(msg) ? 'none' : 'other' });
      const why = /NotAllowed|Permission/i.test(msg) ? 'Your browser blocked camera access: click the camera icon in the address bar and choose “Allow”'
        : /NotFound|Overconstrained/i.test(msg) ? 'No camera found: connect a webcam'
          : /NotReadable|TrackStart/i.test(msg) ? 'The camera is in use by another app (Zoom, Teams, another tab)'
            : `The camera did not start (${String(err && err.message ? err.message : err).slice(0, 60)})`;
      // The player asked for the camera, not for the keyboard: back to the menu with the reason next to the button (1.9.1). The bout
      // used to go on with the keys under a banner that the countdown replaced at once, and on a phone with no controls at all.
      toMenu();
      const note = $('#cam-note');
      note.hidden = false;
      note.textContent = `${why}. Fix it and press “Enter the ring” again, or play without a camera using the button below.`;
    });
  }
}

// Pause freezes the whole simulation in any phase. The rules core also gets its own pause (so it resumes through the
// ready check and a countdown), applied at once with one tick; in phases where the core has no pause (waiting for the
// player) the freeze alone holds the bout.
const IDLE_INPUT = { status: 7, lean: 0, block: 0, punchMask: 0 };
function togglePause() {
  if (app.versus) { // the pause is the core's, requested through the lockstep so both machines take it on the same frame
    const phase = app.core.snapshot().match.phaseName;
    if (phase === 'MatchOver') return;
    app.versus.ctl |= phase === 'Paused' ? 2 : 1;
    return;
  }
  if (app.state === 'playing') {
    const phase = app.core.snapshot().match.phaseName;
    if (phase === 'MatchOver') return;
    app.core.pause();
    app.core.frame(1 / 100, IDLE_INPUT); // >= one 120 Hz tick: the core takes the request now
    const snap = app.core.snapshot();
    const ev = app.versus && app.versus.lock.takeEvents ? app.versus.lock.takeEvents() : app.core.drainEvents();
    for (const e of ev.combat) onCombat(e, snap);
    for (const e of ev.match) onMatch(e, snap);
    app.state = 'paused';
    $('#pause').hidden = false;
    $('#recal').hidden = !(app.cameraInput && app.cameraInput.active);
  } else if (app.state === 'paused') {
    resumeBout();
  }
}

function resumeBout() {
  if (app.versus) { app.versus.ctl |= 2; return; }
  if (app.core.snapshot().match.phaseName === 'Paused') app.core.resume();
  app.state = 'playing';
  $('#pause').hidden = true;
}

// Losing focus (Alt+Tab, another window, minimised) pauses the bout instead of letting the bot hit a ghost.
function autoPause() {
  if (app.versus) {
    const phase = app.core.snapshot().match.phaseName;
    if (!document.hidden && !app.versus.blurPause) return;
    if (phase !== 'Paused' && phase !== 'MatchOver') app.versus.ctl |= 1;
    return;
  }
  if (app.state !== 'playing' || app.frozen) return;
  togglePause();
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(() => {});
}

function toMenu() {
  endTutorial();
  ratingAbandon();
  if (app.versus) leaveOnline();
  app.state = 'menu';
  $('#pause').hidden = true;
  app.hud.hideResults();
  app.hud.show(false);
  $('#help').hidden = true;
  $('#pad').hidden = true;
  $('#vs-card').hidden = true;
  app.vsCardFor = -1;
  $('#menu').hidden = false;
  syncMenu();
}

// ---------------------------------------------------------------- tutorial (tutorial.js): first "ENTER THE RING" of a new player, or the menu link
const tutorialSeen = () => !!pageStore.get(TUTORIAL_KEY);
const controlKind = () => (settings.control === 'camera' || settings.control === 'phone' ? 'camera' : TOUCH ? 'touch' : 'keys');
// 1.11: "Stance: southpaw" — the right hand forward. Only the camera cares (keys and buttons name the strikes, not the hands).
const southpaw = () => settings.stance === 'southpaw';
function startTutorial(where) {
  endTutorial();
  const startedAt = performance.now();
  const t = new Tutorial({
    control: controlKind(), root: $('#stage'), southpaw: southpaw(),
    onStep: () => app.sound.ui(),
    onDone: () => {
      pageStore.set(TUTORIAL_KEY, 'done');
      track('tutorial', { result: 'done', seconds: (performance.now() - startedAt) / 1000, where, control: t.control });
      app.hud.banner('READY!', 'next: a short bout', 1.6, 'good');
      app.tutorialNext = 1.8; // seconds of the bag, then the bout
    },
    onSkip: (step) => {
      pageStore.set(TUTORIAL_KEY, pageStore.get(TUTORIAL_KEY) || 'skipped');
      track('tutorial', { result: 'skipped', step, seconds: (performance.now() - startedAt) / 1000, where, control: t.control });
      startBout();
    },
  });
  app.tutorial = t;
  app.tutorialNext = 0;
  startBout(null, { mode: 'training', level: 0, tutorial: true });
}
function endTutorial() {
  if (!app.tutorial) return;
  const t = app.tutorial;
  app.tutorial = null;
  app.tutorialNext = 0;
  if (!t.finished) { t.finished = true; pageStore.set(TUTORIAL_KEY, pageStore.get(TUTORIAL_KEY) || 'skipped'); track('tutorial', { result: 'left', step: t.index }); }
  t.destroy();
}
function tutorialStep(dt, snap) {
  const t = app.tutorial;
  if (!t) return;
  if (app.tutorialNext > 0) {
    app.tutorialNext -= dt;
    if (app.tutorialNext <= 0) startBout(null, { mode: 'short', level: settings.level < 0 ? -1 : 0 }); // the ladder's first rung, short
    return;
  }
  if (snap.match.phaseName === 'Training') t.update(dt, snap);
  // while the camera calibrates its own message is on screen; with keys the card is there from the first frame
  if (t.el) t.el.root.hidden = t.control === 'camera' && snap.match.phaseName !== 'Training' && !t.finished;
}

// ---------------------------------------------------------------- events
// what went wrong in this bout, for the one tip on the results screen (tutorial.js resultTip)
const TAKEN_KIND = { 0: 'straight', 1: 'kick', 2: 'elbow', 3: 'knee', 4: 'hook', 5: 'upper' };
function countBout(e, playerActs, meHit) {
  const st = app.boutStats;
  if (!st) return;
  if (e.typeName === 'HitConfirmed') {
    if (meHit) {
      const k = e.kind === 0 && e.zone === 1 ? 'body' : TAKEN_KIND[e.kind] || 'straight';
      st.taken[k]++;
      if (e.counter) st.counters++;
    } else if (playerActs && e.smothered) st.smothered++;
  } else if (e.typeName === 'Whiffed' && playerActs) st.whiffs++;
  else if (e.typeName === 'StaminaExhausted' && e.actor === app.viewSlot) st.gassed++;
}

const slotKey = (slot) => (slot === 0 ? 'player' : 'opponent');

function onCombat(e, snap) {
  const actor = slotKey(e.actor);
  const target = slotKey(e.target);
  const me = meKey();
  const playerActs = e.actor === app.viewSlot;
  const type = e.typeName;
  if (app.tutorial) app.tutorial.onCombat(e);
  countBout(e, playerActs, target === me);
  if (type === 'AttackStarted' && playerActs && !app.firstPunchSent && app.boutStartedAt) {
    app.firstPunchSent = true;
    track('first_punch', { ms: performance.now() - app.boutStartedAt, kind: e.kind });
  }
  const pan = playerActs ? -0.2 : 0.25; // (sound) the camera stands behind the player's right shoulder
  if (type === 'AttackStarted') app.sound.servo(e.hand === 1 ? 1.1 : 0.8, pan);
  if (type === 'AttackActive') {
    app.sound.whoosh(e.hand === 1 ? 1.1 : 0.85, pan);
    return;
  }
  if (type === 'HitConfirmed') {
    const power = Math.min(1.6, e.damage / 2.2 + (e.counter ? 0.3 : 0));
    let at;
    if (target === 'opponent' && app.training) at = stagePoint(snap.opponent.position - 0.18, e.zone === 2 ? 0.55 : e.zone === 1 ? 1.1 : 1.45);
    else {
      at = app.rigs[target].headWorld();
      if (e.zone === 1) at.y -= 0.45; // body shot: the spark is on the ribs
      if (e.zone === 2) at.y -= 1.2;  // low kick: on the thigh
    }
    const dir = stageDir().multiplyScalar(playerActs ? 1 : -1).setY(0.15).normalize();
    app.sparks.burst(at, dir, e.counter ? 'counter' : 'hit', 0.7 + 0.4 * power);
    app.sound.hit(0.7 + 0.3 * power, !!e.counter, pan, e.zone);
    if (app.training && target === 'opponent') app.bag.hit(power, e.hand === 0 ? 1 : -1);
    else app.anim[target].takeHit(e.hand, e.damage, !!e.counter, e.zone);
    if (e.kind !== 0) app.shake.add(target === me ? 0.25 : 0.12); // legs, elbows and knees land heavier
    // the heavier the blow the longer both robots hang on the impact (animation only; the rules keep running)
    app.hitStop = e.tired ? 0.02 : Math.min(0.09, 0.035 + 0.03 * power + (e.counter ? 0.025 : 0));
    app.shake.add((target === me ? 0.45 * power : 0.18 * power) * (0.3 + 0.7 * calm()));
    if (power > 1.0 || e.counter) app.punch = Math.max(app.punch || 0, Math.min(1, power - 0.3));
    if (target === me) app.hud.flash('hit');
    if (playerActs) {
      if (e.tired) app.hud.feed('TIRED — WEAK PUNCH. TAKE A BREATHER', 'warn');
      else if (e.throughGuard) app.hud.feed('UPPERCUT THROUGH THE GUARD!', 'good');
      else if (e.counter && e.kind === 5) app.hud.feed('UPPERCUT COUNTERS THE DUCK!', 'good');
      else if (e.counter) app.hud.feed('COUNTERPUNCH!', 'good');
      else if (e.glancing) app.hud.feed('GLANCING HIT', '');
      else if (e.smothered) app.hud.feed('TOO CLOSE — STEP BACK', 'warn');
      else if (e.kind === 1 && e.zone === 2) app.hud.feed('LOW KICK — OPPONENT LIMPING', 'good');
      else if (e.kind === 1) app.hud.feed('KICK!', 'good');
      else if (e.kind === 2) app.hud.feed('ELBOW STRIKE!', 'good');
      else if (e.kind === 3) app.hud.feed('KNEE TO THE BODY!', 'good');
      else if (e.kind === 4 && e.dodge) app.hud.feed('HOOK CAUGHT THE SLIP!', 'good');
      else if (e.kind === 4) app.hud.feed(e.zone === 1 ? 'LIVER HOOK!' : 'HOOK!', 'good');
      else if (e.kind === 5) app.hud.feed('UPPERCUT!', 'good');
      else if (e.zone === 1) app.hud.feed('BODY SHOT!', 'good');
      if (e.combo >= 2) app.hud.combo(e.combo);
    } else if (e.throughGuard) app.hud.feed('UPPERCUT THROUGH YOUR GUARD — SLIP IT', 'bad');
    else if (e.counter && e.kind === 5) app.hud.feed('DUCKED INTO AN UPPERCUT — SLIP IT INSTEAD', 'bad');
    else if (e.kind === 4 && e.dodge) app.hud.feed('HOOKS FOLLOW SLIPS — DUCK OR BLOCK', 'bad');
    else if (e.counter) app.hud.feed('CAUGHT BY A COUNTER', 'bad');
    else if (e.kind === 1 && e.zone === 2) app.hud.feed('LOW KICK: YOU ARE SLOWED', 'bad');
    else if (e.kind === 1) app.hud.feed('KICK TAKEN', 'bad');
    else if (e.kind === 2) app.hud.feed('ELBOW TAKEN', 'bad');
    else if (e.kind === 3) app.hud.feed('KNEE TAKEN', 'bad');
    else if (e.zone === 1 && !e.glancing) app.hud.feed('BODY SHOT TAKEN', 'bad');
    if (power > 1.1) app.sound.crowdSwell(0.6);
    return;
  }
  if (type === 'Blocked') {
    const rig = app.rigs[target];
    const at = app.training && target === 'opponent' ? stagePoint(snap.opponent.position - 0.18, 1.45)
      : rig.fistWorld('l').add(rig.fistWorld('r')).multiplyScalar(0.5);
    app.sparks.burst(at, stageDir().multiplyScalar(playerActs ? 1 : -1).setY(0.2).normalize(), 'block', 0.7);
    app.sound.block(0.9, pan);
    if (!(app.training && target === 'opponent')) app.anim[target].takeBlocked(e.damage / 0.15);
    app.shake.add(target === me ? 0.12 : 0.05);
    if (!playerActs) app.hud.feed('BLOCK', 'good');
    return;
  }
  if (type === 'GuardBroken') {
    app.hud.feed(playerActs ? 'GUARD BREAK!' : 'GUARD BROKEN', playerActs ? 'good' : 'bad');
    return;
  }
  if (type === 'Dodged') {
    if (e.ducked) app.hud.feed(playerActs ? 'OPPONENT DUCKED — THROW AN UPPERCUT' : 'DUCK!', playerActs ? '' : 'good');
    else app.hud.feed(playerActs ? 'OPPONENT SLIPPED' : 'SLIP!', playerActs ? '' : 'good');
    return;
  }
  if (type === 'Whiffed' && playerActs) {
    app.hud.feed('OUT OF REACH — STEP FORWARD', 'warn');
    return;
  }
  if (type === 'StaminaExhausted' && actor === me) {
    app.hud.feed('EXHAUSTED — CATCH YOUR BREATH', 'warn');
    return;
  }
  if (type === 'KnockedDown') {
    app.sound.knockdown();
    app.shake.add(0.7 * (0.3 + 0.7 * calm()));
    app.slowmo = 0.45 * calm();
    app.punch = 1;
    const foeName = app.boutCfg && app.boutCfg.rung >= 0 ? LADDER[app.boutCfg.rung].name : NAMES[1];
    app.hud.banner('KNOCKDOWN', actor === me ? '' : (app.versus ? 'OPPONENT' : foeName), 1.6, actor === me ? 'bad high' : 'good high');
    return;
  }
  if (type === 'GotUp') {
    app.hud.resetTrail(actor === 'player' ? 'p' : 'o');
    app.hud.feed(actor === me ? 'YOU ARE UP' : 'OPPONENT IS UP', actor === me ? 'good' : 'warn');
    return;
  }
  if (type === 'KnockedOut') {
    app.sound.crowdSwell(2);
    app.hud.banner('KNOCKOUT', '', 2.6, actor === me ? 'bad' : 'good');
  }
}

function onMatch(e, snap) {
  const type = e.typeName;
  if (type === 'CountdownTick') {
    app.hud.banner(String(e.countdownSeconds), snap.match.round > 0 ? `ROUND ${snap.match.round}` : '', 0.9);
    app.sound.count();
  } else if (type === 'RoundStarted') {
    ratingStarted();
    app.sound.bell(1);
    app.hud.banner('FIGHT!', '', 0.9, 'good');
  } else if (type === 'RoundEnded') {
    app.sound.bell(2);
    const m = snap.match;
    app.hud.banner('END OF ROUND', `judges: ${m.judge1Player}–${m.judge1Opponent} · ${m.judge2Player}–${m.judge2Opponent} · ${m.judge3Player}–${m.judge3Opponent}`, 3.0);
  } else if (type === 'KnockdownCount') {
    app.sound.count();
  } else if (type === 'MatchEnded') {
    app.sound.bell(3);
    const m = snap.match;
    app.anim.player.outcome = m.hasWinner ? (m.winner === 0 ? 'win' : 'lose') : '';
    app.anim.opponent.outcome = m.hasWinner ? (m.winner === 1 ? 'win' : 'lose') : '';
    app.resultTimer = 2.6;
    const me = snap[meKey()];
    const rung = app.boutCfg && !app.versus ? app.boutCfg.rung : -1;
    if (rung >= 0 && m.hasWinner && m.winner === app.viewSlot) {
      const title = rung === LADDER.length - 1 && !career.champion;
      career.win(rung);
      track('ladder_win', { rung, title });
    }
    track('bout_end', { result: m.hasWinner ? (m.winner === app.viewSlot ? 'win' : 'loss') : 'draw', method: m.result, rounds: m.round,
      seconds: (performance.now() - (app.boutStartedAt || performance.now())) / 1000, level: settings.level, rung, online: !!app.versus,
      control: app.cameraInput && app.cameraInput.active ? 'camera' : 'keys', thrown: me.thrown, landed: me.landed, knockdowns: snap[meKey() === 'player' ? 'opponent' : 'player'].knockdowns });
    track('strike_use', { counts: { hooks: me.hooksThrown, uppercuts: me.uppercutsThrown, kicks: me.kicksThrown, elbows: me.elbowsThrown,
      knees: me.kneesThrown, ducks: me.ducksMade, blocks: me.blocksMade, dodges: me.dodgesMade } });
    ratingFinish();
  } else if (type === 'Paused' && e.reason === 2) {
    app.hud.banner('TRACKING LOST', app.versus ? 'one player is out of frame' : 'step into view', 2.0, 'warn');
  } else if (type === 'PhaseChanged' && app.versus && e.phaseName === 'WaitingForPlayer' && app.core.enums.phase[e.previousPhase] !== 'WaitingForPlayer') {
    versusRematchVisuals(); // the lockstep took a rematch on both machines
  }
}

// ---------------------------------------------------------------- results screen
// The core's numbers (hud.js), plus: one tip from what went wrong, "a stronger opponent" after a win, and after the first finished bout
// the nickname card (the rating asks for a name only once the player has seen a whole bout).
function showResults(snap) {
  const ladderRung = !app.versus && app.boutCfg ? app.boutCfg.rung : -1;
  app.hud.results(snap, ladderRung >= 0 ? [NAMES[0], LADDER[ladderRung].name] : NAMES);
  const resPic = $('#res-pic'); // 1.12: the ladder opponent's portrait next to the verdict
  resPic.src = ladderRung >= 0 ? portraitOf(ladderRung) : '';
  resPic.hidden = !resPic.src;
  const m = snap.match;
  const me = snap[meKey()];
  const foe = snap[meKey() === 'player' ? 'opponent' : 'player'];
  const won = m.hasWinner ? m.winner === app.viewSlot : null;
  const cfg = app.boutCfg || { mode: settings.mode, level: settings.level, rung: -1 };
  const rung = app.versus ? -1 : cfg.rung;
  let tip = app.versus ? '' : resultTip(app.boutStats || {}, me, foe, { won, level: rung >= 0 ? LADDER[rung].level : cfg.level, camera: controlKind() === 'camera', southpaw: southpaw() });
  let again = 'REMATCH';
  if (rung >= 0) {
    // the ladder: a win opens the next opponent (named on the button), a loss gets the tip against this one
    const last = rung === LADDER.length - 1;
    if (won === true) {
      const nx = LADDER[career.next];
      tip = last ? `You are the IRON ECHO champion. Now defend the belt: ${LADDER[rung].name} wants a rematch.`
        : `Next up: ${nx.name}, ${nx.title}. ${nx.style}`;
      again = last ? 'DEFEND THE TITLE' : `NEXT: ${nx.name}`;
    } else {
      tip = `${LADDER[rung].name}: ${LADDER[rung].tip.charAt(0).toLowerCase()}${LADDER[rung].tip.slice(1)} ${tip}`.trim();
    }
  }
  $('#rematch').textContent = again;
  $('#res-tip').textContent = tip;
  $('#res-tip').hidden = !tip;
  $('#res-up').hidden = !(!app.versus && rung < 0 && won === true && cfg.level >= 0 && cfg.level < 2);
  pageStore.set('ironecho.boutsDone', String(boutsDone() + 1));
  const askNick = rating.enabled && !rating.nick && !app.versus;
  $('#res-nick').hidden = !askNick;
  feedbackAsk({ rung, won, level: cfg.level });
  if (askNick) { $('#res-nick-note').textContent = ''; $('#res-nick-in').value = ''; }
}
const boutsDone = () => Number(pageStore.get('ironecho.boutsDone') || 0);

// 1.11: "What got in your way this bout?" — the one question on the results screen, answered with a tap (and a line of text if the player wants). It goes
// with the anonymous statistics (so only when they are on), once a visit; the answers are read with Tools/Build/Web/api/events_report.sql.
function feedbackAsk(ctx) {
  const box = $('#res-fb');
  box.hidden = !tele || !tele.enabled || !!app.versus || !!app.feedbackSent;
  if (box.hidden) return;
  app.feedbackCtx = ctx;
  for (const b of box.querySelectorAll('[data-fb]')) b.classList.remove('sel');
  $('#fb-more').hidden = true;
  $('#fb-text').value = '';
  $('#fb-note').textContent = '';
}
function wireFeedback() {
  const box = $('#res-fb');
  for (const b of box.querySelectorAll('[data-fb]')) {
    b.addEventListener('click', () => {
      b.classList.toggle('sel');
      if (b.dataset.fb === 'fine' && b.classList.contains('sel')) for (const o of box.querySelectorAll('[data-fb]')) if (o !== b) o.classList.remove('sel');
      if (b.dataset.fb !== 'fine') box.querySelector('[data-fb="fine"]').classList.remove('sel');
      $('#fb-more').hidden = !box.querySelector('[data-fb].sel');
    });
  }
  $('#fb-send').addEventListener('click', () => {
    const picks = [...box.querySelectorAll('[data-fb].sel')].map((o) => o.dataset.fb).join(',');
    if (!picks) return;
    const c = app.feedbackCtx || {};
    track('feedback', { picks, text: $('#fb-text').value.trim().slice(0, 80), rung: c.rung ?? -1, level: c.level ?? 0,
      won: c.won === true ? 1 : c.won === false ? 0 : -1, control: controlKind(), southpaw: southpaw() ? 1 : 0 });
    app.feedbackSent = true;
    for (const o of box.querySelectorAll('[data-fb]')) o.disabled = true;
    $('#fb-more').hidden = true;
    $('#fb-note').textContent = 'Thanks — I will read it and fix what I can.';
  });
}

// ---------------------------------------------------------------- the ladder (ladder.js): six opponents, one after another
const career = new LadderProgress(pageStore);
app.career = career;

// The opponent's frame and paint: the ladder's rungs are built on the Forge or the Ember frame; a free fight and the online duel use Ember.
function useOpponent(foe) {
  if (!app.oppRigs) return;
  const want = foe && foe.chassis === 'forge' ? app.oppRigs.forge : app.oppRigs.ember;
  if (app.rigs.opponent !== want) {
    const tilt = app.holders.opponent.tilt;
    tilt.remove(app.rigs.opponent.root);
    tilt.add(want.root);
    app.rigs.opponent = want;
    app.anim.opponent = want === app.oppRigs.forge ? app.oppAnims.forge : app.oppAnims.ember;
  }
  want.setLivery(foe ? foe.livery : null);
  app.anim.opponent.setStyle(foe ? foe.body : null);
}

// 1.12: a portrait of every ladder opponent, taken once from its own robot, paint and stance (the menu's ladder, the card before a bout,
// the website). Drawn into the bottom-left corner of the canvas and copied out in the same task, so it has the ring's tone mapping and
// colour; the next frame paints over the corner. Returns JPEG data URLs, or null when the window is too small to hold one (try later).
function renderPortraits(w = 160, h = 200, quality = 0.86) {
  const r = app.renderer;
  const cv = r.domElement;
  const pr = r.getPixelRatio();
  if (cv.width < w * pr || cv.height < h * pr) return null;
  const cam = new THREE.PerspectiveCamera(30, w / h, 0.05, 80);
  const op = app.holders.opponent;
  const keep = { player: app.holders.player.face.visible, bag: app.bag.group.visible, pos: op.face.position.clone(), rot: op.face.rotation.y };
  app.holders.player.face.visible = false;
  app.bag.group.visible = false;
  const out = [];
  try {
    for (const f of LADDER) {
      useOpponent(f);
      app.rigs.opponent.root.visible = true;
      op.face.position.set(0, 0, 0);
      op.face.rotation.y = Math.PI;
      op.tilt.rotation.z = 0;
      for (let k = 0; k < 45; k++) app.anim.opponent.update(1 / 60, IDLE, { gap: 1.35, phase: 'Menu' });
      // from his right-front: a boxer stands bladed, lead shoulder forward, so this is the side his chest and both gloves face
      cam.position.set(-2.2, 1.42, -0.72); // a touch below the eyes and back far enough for the whole head with some air above it
      cam.lookAt(0, 1.56, -0.04);
      updateRingOcclusion(app.ring, cam.position, { x: 0, y: 1.3, z: 0 }, 1);
      r.setScissorTest(true);
      r.setViewport(0, 0, w, h);
      r.setScissor(0, 0, w, h);
      r.render(app.scene, cam);
      const c = document.createElement('canvas');
      c.width = Math.round(w * pr);
      c.height = Math.round(h * pr);
      c.getContext('2d').drawImage(cv, 0, cv.height - c.height, c.width, c.height, 0, 0, c.width, c.height);
      out.push(c.toDataURL('image/jpeg', quality));
    }
  } finally {
    r.setScissorTest(false);
    const size = r.getSize(new THREE.Vector2());
    r.setViewport(0, 0, size.x, size.y);
    app.holders.player.face.visible = keep.player;
    app.bag.group.visible = keep.bag;
    op.face.position.copy(keep.pos);
    op.face.rotation.y = keep.rot;
    app.menuFoeShown = undefined; // the menu puts its own opponent back
  }
  return out;
}
app.renderPortraits = renderPortraits; // the website's opponent cards are made from these (Tools/Build/Web/portraits.js)
const portraitOf = (rung) => (app.portraits && app.portraits[rung]) || '';

// 1.12: the menu as a fighter-select screen. On a wide screen the menu is a sidebar and the next opponent stands in the ring to its right,
// with a name plate; elsewhere (phones, narrow windows) the old slow orbit around both robots behind a centred menu.
const menuFoe = () => (settings.level < 0 && settings.mode !== 'training' ? career.current() : -1);
const showcaseOn = () => !!globalThis.matchMedia && matchMedia('(min-width: 900px) and (min-aspect-ratio: 6/5)').matches;
function syncMenuFoe() {
  const el = $('#menu-foe');
  if (!el) return;
  const r = menuFoe();
  const f = r >= 0 ? LADDER[r] : null;
  el.querySelector('.mf-n').textContent = settings.mode === 'training' ? 'TRAINING' : f
    ? (r === LADDER.length - 1 ? `TITLE FIGHT · ${r + 1} of ${LADDER.length}` : `NEXT BOUT · ${r + 1} of ${LADDER.length}`) : 'FREE FIGHT';
  el.querySelector('.mf-name').textContent = settings.mode === 'training' ? 'PUNCHING BAG' : f ? f.name : NAMES[1];
  el.querySelector('.mf-title').textContent = settings.mode === 'training' ? 'no timer' : f ? f.title : `${LEVEL_LABEL[Math.max(0, settings.level)] || ''}`;
  el.querySelector('.mf-style').textContent = settings.mode === 'training' ? 'Drill your punches and combos: the bag never hits back.' : f ? f.style : 'Off-ladder bout: counts toward the leaderboard if you have a nickname.';
  const pips = el.querySelector('.mf-pips');
  pips.textContent = '';
  if (f) LADDER.forEach((_, i) => { const p = document.createElement('i'); p.className = career.beaten.includes(i) ? 'done' : i === r ? 'now' : ''; pips.append(p); });
}

// The card before a ladder bout: who it is, how it fights, what works against it. Shown during the flyover and the countdown.
function showVsCard(rung) {
  const el = $('#vs-card');
  if (rung < 0) { el.hidden = true; return; }
  const f = LADDER[rung];
  el.querySelector('.vs-n').textContent = rung === LADDER.length - 1 ? `TITLE FIGHT · ${rung + 1} of ${LADDER.length}` : `BOUT ${rung + 1} of ${LADDER.length}`;
  el.querySelector('.vs-name').textContent = f.name;
  el.querySelector('.vs-title').textContent = f.title;
  el.querySelector('.vs-style').textContent = f.style;
  el.querySelector('.vs-tip').textContent = f.tip;
  const pic = el.querySelector('.vs-pic');
  pic.src = portraitOf(rung);
  pic.hidden = !pic.src;
  el.hidden = false;
  app.vsCardFor = rung;
}

// The menu's ladder: six names, the beaten ones ticked, the next one lit; a beaten rung can be picked to fight again.
function renderLadder() {
  const box = $('#ladder');
  if (!box) return;
  box.hidden = settings.level >= 0 || settings.mode === 'training';
  box.textContent = '';
  const cur = career.current();
  LADDER.forEach((f, r) => {
    const b = document.createElement('button');
    b.type = 'button';
    const done = career.beaten.includes(r);
    const open = career.isOpen(r);
    b.className = `rung${done ? ' done' : ''}${r === cur ? ' now' : ''}${open ? '' : ' locked'}`;
    b.disabled = !open;
    b.title = open ? `${f.name}, ${f.title}: ${f.style}` : 'Unlocks when you beat the previous opponent';
    b.innerHTML = `<span class="pic"><img alt=""><i>${r + 1}</i></span><b></b><small></small>`;
    const img = b.querySelector('img');
    if (portraitOf(r)) img.src = portraitOf(r); else img.hidden = true;
    b.querySelector('b').textContent = open ? f.name : '???';
    b.querySelector('small').textContent = done ? 'beaten' : r === cur ? 'next' : open ? f.title : 'locked';
    b.addEventListener('click', () => { career.pick = r === career.next ? null : r; syncMenu(); });
    box.append(b);
  });
}

// ---------------------------------------------------------------- rating
// Solo bouts against the bot count in a table shared by everybody (server: api/ratings). The page only records the bout; the server plays the
// recording again on its own copy of the rules core and rates what really happened.
const ratingStorage = (() => {
  try { localStorage.setItem('ironecho.probe', '1'); localStorage.removeItem('ironecho.probe'); return localStorage; } catch { /* private mode */ }
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
})();
const rating = new RatingClient({ api: (globalThis.IRONECHO_DEPS && globalThis.IRONECHO_DEPS.ratingApi) || '', storage: ratingStorage,
  coreId: ratingCoreId(globalThis.IRONECHO_CORE_WASM_B64) });
app.rating = rating;
const LEVEL_NAME = ['easy', 'normal', 'hard'];
const ratingLadder = () => (app.cameraInput && app.cameraInput.active ? 'camera' : 'keys');

function ratingNote(text, cls = '') {
  const el = $('#nick-note');
  el.textContent = text;
  el.className = `note ${cls}`;
}

function ratingBegin(online, mode, seed, roundSeconds) {
  app.rated = null;
  $('#res-rating').textContent = '';
  // the shared rating is for the fixed levels (the server replays a bout by its level); a ladder bout is the player's own progress
  if (online || mode !== 0 || !rating.enabled || !rating.nick || settings.level < 0 || (app.boutCfg && app.boutCfg.rung >= 0)) return;
  app.core.recorder = new BoutRecorder({ v: 1, core: rating.coreId, level: settings.level, seed, roundSeconds, mode: settings.mode });
  app.rated = { level: settings.level, begun: false, sent: false };
}

// The first bell: from now on leaving the bout is a loss. The marker in the storage settles it even if the tab is closed.
function ratingStarted() {
  const r = app.rated;
  if (!r || r.begun) return;
  r.begun = true;
  rating.pendingStart(r.level, ratingLadder());
}

function ratingAbandon() {
  const r = app.rated;
  app.rated = null;
  if (app.core) app.core.recorder = null;
  if (!r || !r.begun || r.sent) return;
  r.sent = true;
  rating.forfeit(r.level, ratingLadder()).then((a) => {
    if (a && a.ok) ratingNote(`Bout abandoned — loss: rating ${a.rating} (${a.delta >= 0 ? '+' : ''}${a.delta}).`, 'bad');
  });
}

function ratingMessage(a) {
  if (a.ok) {
    const sign = a.delta > 0 ? 'up' : a.delta < 0 ? 'down' : '';
    const word = { win: 'VICTORY', loss: 'DEFEAT', draw: 'DRAW' }[a.result] || '';
    const el = document.createDocumentFragment();
    const add = (tag, text, cls) => { const e = document.createElement(tag); e.textContent = text; if (cls) e.className = cls; el.append(e); el.append(' '); };
    add('span', 'Rating');
    add('b', `${a.rating}${a.provisional ? '?' : ''}`);
    add('span', `${a.delta > 0 ? '+' : ''}${a.delta}`, sign);
    if (a.rank) add('span', `· rank ${a.rank} of ${a.total}`);
    if (a.provisional) add('span', '· provisional: 10 bouts required');
    return { node: el, word };
  }
  const text = {
    network: a.queued ? 'Offline: the bout will be submitted next time you launch the game.' : 'Cannot reach the rating server.',
    old_version: 'Rating not counted: this version is outdated. Refresh the page (Ctrl+F5) or download the latest version.',
    too_fast: 'Rating not counted: bouts less than 15 seconds apart do not count.',
    duplicate: 'This bout has already been counted.',
    not_configured: 'Ratings are currently unavailable (server not configured).',
    unknown_player: 'Profile not recognized: enter your nickname again.',
    too_short: 'Rating not counted: the bout was too short.',
  }[a.error] || `Rating not counted (${a.error || 'error'}).`;
  return { node: document.createTextNode(text), word: '' };
}

function ratingFinish() {
  const r = app.rated;
  if (!r || r.sent || !app.core.recorder) return;
  r.sent = true;
  const box = $('#res-rating');
  box.textContent = 'Rating: server verifying bout…';
  rating.submitBout(app.core.recorder, ratingLadder()).then((a) => {
    app.lastRating = a;
    const m = ratingMessage(a);
    box.textContent = '';
    box.append(m.node);
    refreshProfile();
  });
  app.core.recorder = null;
}

function wireRating() {
  const on = rating.enabled;
  $('#to-rating').hidden = !on;
  if (!on) return;
  $('#nick').value = rating.nick;
  // the menu's field and the card on the results screen
  const claimFrom = (input, note) => async () => {
    const wanted = input.value;
    if (!cleanNick(wanted)) { note('Nickname: 3–16 characters — letters, numbers, spaces, _ . -', 'bad'); return; }
    note('Checking nickname…');
    const r = await rating.claim(wanted);
    if (r.ok) {
      note(r.created ? 'Nickname claimed. Your bot bouts now count toward your rating.' : 'Nickname saved.', 'good');
      input.value = r.nick;
      $('#nick').value = r.nick;
      refreshProfile();
      syncMenu();
    } else note({ taken: 'That nickname is already taken.', invalid_nick: 'Nickname: 3–16 characters — letters, numbers, spaces, _ . -',
      network: 'Cannot reach the rating server.', not_configured: 'Ratings are currently unavailable.', bad_secret: 'Profile mismatch: enter your profile code again.' }[r.error] || `Failed (${r.error}).`, 'bad');
  };
  const resNote = (text, cls = '') => { const el = $('#res-nick-note'); el.textContent = text; el.className = `note ${cls}`; };
  for (const [input, ok, note] of [[$('#nick'), $('#nick-ok'), ratingNote], [$('#res-nick-in'), $('#res-nick-ok'), resNote]]) {
    const claim = claimFrom(input, note);
    ok.addEventListener('click', claim);
    input.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.code === 'Enter' || e.code === 'NumpadEnter') { e.preventDefault(); claim(); } });
  }
  $('#to-rating').addEventListener('click', openRating);
  $('#rt-back').addEventListener('click', () => { $('#rating').hidden = true; $('#menu').hidden = false; });
  for (const b of document.querySelectorAll('[data-group="ladder"] button')) {
    b.addEventListener('click', () => { settings.ladder = b.dataset.value; saveSettings(); renderRating(); });
  }
  $('#rt-copy').addEventListener('click', async () => {
    const code = rating.exportCode();
    if (!code) { $('#rt-note').textContent = 'Enter a nickname first.'; return; }
    try { await navigator.clipboard.writeText(code); $('#rt-note').textContent = 'Code copied: keep it safe like a password.'; } catch { $('#rt-note').textContent = code; }
  });
  $('#rt-import').addEventListener('click', () => {
    const code = window.prompt('Paste your profile code (from another device or a previous installation):');
    if (code === null) return;
    if (rating.importCode(code)) { $('#nick').value = rating.nick; $('#rt-note').textContent = `Profile “${rating.nick}” restored.`; refreshProfile(); renderRating(); }
    else $('#rt-note').textContent = 'Invalid code.';
  });
  rating.flush().then(async (answers) => {
    await refreshProfile();
    const a = answers.find((x) => x && x.ok);
    if (a) ratingNote(a.method === 'forfeit' ? `Previous bout abandoned — loss: rating ${a.rating} (${a.delta}).` : `Previous bout submitted: rating ${a.rating} (${a.delta >= 0 ? '+' : ''}${a.delta}).`, a.delta < 0 ? 'bad' : 'good');
  });
  refreshProfile();
}

// "Rating 1042 · rank 17 of 230" under the nickname field.
async function refreshProfile() {
  if (!rating.enabled) return;
  if (!rating.nick) { if (!$('#nick-note').textContent) ratingNote('Choose a nickname to enter ranked bouts.'); return; }
  const ladder = settings.control === 'camera' || settings.control === 'phone' ? 'camera' : 'keys';
  try {
    const b = await rating.board(ladder, 1);
    if (b.ok && b.me && b.me.games) ratingNote(`${rating.nick} · rating ${b.me.rating}${b.me.provisional ? '?' : ''} · rank ${b.me.rank} of ${b.total} (${ladder === 'camera' ? 'camera' : 'keyboard'})`, 'good');
    else if (b.ok && (!$('#nick-note').textContent || $('#nick-note').classList.contains('bad'))) ratingNote(`${rating.nick} · no ranked bouts yet`, ''); // keeps "Nickname claimed" on screen
  } catch { /* offline: the note stays */ }
}

function openRating() {
  $('#menu').hidden = true;
  $('#rating').hidden = false;
  if (!settings.ladder) settings.ladder = settings.control === 'camera' || settings.control === 'phone' ? 'camera' : 'keys';
  renderRating();
}

async function renderRating() {
  const ladder = settings.ladder === 'camera' ? 'camera' : 'keys';
  for (const b of document.querySelectorAll('[data-group="ladder"] button')) b.classList.toggle('sel', b.dataset.value === ladder);
  const box = $('#rt-table');
  box.textContent = '';
  const msg = (t) => { const d = document.createElement('div'); d.className = 'empty'; d.textContent = t; box.append(d); };
  msg('Loading leaderboard…');
  let b;
  try { b = await rating.board(ladder, 50); } catch { box.textContent = ''; msg('Cannot reach the rating server.'); return; }
  box.textContent = '';
  if (!b.ok) { msg(b.error === 'not_configured' ? 'Ratings are currently unavailable.' : 'Could not load the leaderboard.'); return; }
  if (!b.rows.length) msg('No entries yet. Complete a bout to take first place.');
  else {
    const table = document.createElement('table');
    const head = table.createTHead().insertRow();
    for (const h of ['#', 'Nickname', 'Rating', 'Bouts', 'W–L–D']) { const th = document.createElement('th'); th.textContent = h; head.append(th); }
    const body = table.createTBody();
    for (const r of b.rows) {
      const tr = body.insertRow();
      if (b.me && r.nick === b.me.nick) tr.className = 'me';
      for (const v of [r.rank, r.nick, `${r.rating}${r.provisional ? '?' : ''}`, r.games, `${r.wins}–${r.losses}–${r.draws}`]) tr.insertCell().textContent = String(v);
    }
    box.append(table);
  }
  const me = $('#rt-me');
  if (b.me && b.me.games) me.textContent = `You: ${b.me.nick} · rating ${b.me.rating}${b.me.provisional ? '? (provisional)' : ''} · rank ${b.me.rank} of ${b.total} · ${b.me.games} bouts (${b.me.wins}–${b.me.losses}–${b.me.draws}), knockouts: ${b.me.kos}`;
  else if (rating.nick) me.textContent = `You: ${rating.nick} · no bouts on this leaderboard yet.`;
  else me.textContent = 'Choose a nickname in the menu to appear on the leaderboard.';
}

// ---------------------------------------------------------------- online duel
const netUi = { room: null };
function lobbyStatus(text, bad = false) {
  const el = $('#on-status');
  el.textContent = text;
  el.classList.toggle('bad', !!bad);
}

function openLobby() {
  $('#menu').hidden = true;
  $('#online').hidden = false;
  $('#on-code').hidden = true;
  lobbyStatus('One player creates a room and shares the link or code. The other opens the link or enters the code.');
  $('#on-create').disabled = false;
  $('#on-join').disabled = false;
}

function closeLobby() {
  leaveOnline();
  $('#online').hidden = true;
  $('#menu').hidden = false;
}

// The opponent's live camera next to the fight (and ours going to them): a small picture, click to hide it.
function oppVideoBox() {
  let box = document.getElementById('opp-cam');
  if (box) return box;
  const style = document.createElement('style');
  style.textContent = `#opp-cam{position:absolute;left:16px;top:calc(env(safe-area-inset-top,0px) + 92px);width:min(24vw,240px);aspect-ratio:4/3;border-radius:6px;overflow:hidden;
    border:1px solid rgba(255,255,255,.14);background:#000;z-index:5;cursor:pointer}
    #opp-cam video{position:absolute;inset:0;width:100%;height:100%;object-fit:contain}
    #opp-cam span{position:absolute;left:0;right:0;bottom:0;padding:2px 6px;background:rgba(10,11,14,.78);font:700 11px/1.3 Inter,system-ui,sans-serif;letter-spacing:.08em;color:#ffd6cc}`;
  document.head.appendChild(style);
  box = document.createElement('div');
  box.id = 'opp-cam';
  box.hidden = true;
  box.innerHTML = '<video playsinline autoplay muted></video><span>OPPONENT</span>';
  box.addEventListener('click', () => { box.querySelector('video').hidden = !box.querySelector('video').hidden; });
  document.querySelector('#stage').appendChild(box);
  return box;
}

function showOpponentVideo(stream) {
  const box = oppVideoBox();
  const v = box.querySelector('video');
  v.hidden = false;
  v.srcObject = stream;
  v.play().catch(() => {});
  box.hidden = false;
}

function hideOpponentVideo() {
  const box = document.getElementById('opp-cam');
  if (!box) return;
  box.hidden = true;
  const v = box.querySelector('video');
  if (v) v.srcObject = null;
}

// Our camera's picture: the webcam stream of the camera control (or the stream of a phone used as the camera); QA can supply one.
function localVideoStream() {
  if (app.videoSource) return app.videoSource();
  const c = app.cameraInput;
  const s = c && c.active && c.video ? c.video.srcObject : null;
  return s && s.getVideoTracks && s.getVideoTracks().length ? s : null;
}

// the camera starts a moment after the bout does: send as soon as there is a picture (up to ~40 s), unless the player opted out
function startSendingVideo(room) {
  if (!settings.shareVideo) return;
  let tries = 0;
  const timer = setInterval(() => {
    if (!app.versus || app.versus.room !== room || ++tries > 80) { clearInterval(timer); return; }
    const s = localVideoStream();
    if (!s) return;
    clearInterval(timer);
    room.sendVideo(new MediaStream(s.getVideoTracks()));
    app.versus.sendingVideo = true;
  }, 500);
}

function leaveOnline() {
  hideOpponentVideo();
  if (netUi.room) { netUi.room.close(); netUi.room = null; }
  if (app.versus) app.versus = null;
  app.viewSlot = 0;
  if (app.anim) app.anim.opponent.isBot = true;
  const badge = document.getElementById('net-state');
  if (badge) badge.hidden = true;
}

function onPeerLeft() {
  if (!app.versus) { lobbyStatus('Opponent disconnected.', true); return; }
  const over = app.core.snapshot().match.phaseName === 'MatchOver';
  app.hud.banner(over ? 'OPPONENT LEFT' : 'OPPONENT DISCONNECTED', 'returning to menu', 3, 'warn');
  setTimeout(() => { if (app.versus || netUi.room) { leaveOnline(); toMenu(); $('#menu-load').hidden = false; $('#menu-load').textContent = 'Opponent disconnected.'; } }, 3000);
}

async function createRoom() {
  leaveOnline();
  $('#on-create').disabled = true;
  const room = new NetRoom();
  netUi.room = room;
  room.on('error', (msg) => lobbyStatus(msg, true)).on('close', onPeerLeft);
  room.on('video', showOpponentVideo).on('videoEnd', hideOpponentVideo);
  room.on('open', async () => {
    lobbyStatus('Opponent connected. Checking connection…');
    const rtt = await room.measure();
    const start = { t: 'start', seed: (Date.now() % 100000) + 1, delay: netChooseRollbackDelay(rtt), rb: 1, roundSeconds: settings.mode === 'short' ? 45 : 0 };
    room.send(start);
    lobbyStatus(`Connection: ${Math.round(rtt)} ms. Starting!`);
    beginVersus(room, 0, start);
  });
  lobbyStatus('Creating room…');
  try {
    const code = await room.host();
    $('#on-code').hidden = false;
    $('#on-code-text').textContent = code;
    const link = `${location.origin}${location.pathname}?room=${code}`;
    $('#on-link').textContent = link;
    $('#on-copy').onclick = async () => {
      try { await navigator.clipboard.writeText(link); $('#on-copy').textContent = 'LINK COPIED'; } catch { $('#on-copy').textContent = 'SELECT AND COPY THE LINK ABOVE'; }
    };
    lobbyStatus('Waiting for an opponent. Send them the link or room code.');
  } catch (err) {
    lobbyStatus(err.message || String(err), true);
    $('#on-create').disabled = false;
    room.close();
    netUi.room = null;
  }
}

async function joinRoom(rawCode) {
  leaveOnline();
  const code = NET_NORMALIZE_CODE(rawCode);
  $('#on-input').value = code;
  if (code.length !== 6) { lobbyStatus('Room codes have 6 characters.', true); return; }
  $('#on-join').disabled = true;
  const room = new NetRoom();
  netUi.room = room;
  room.on('error', (msg) => { lobbyStatus(msg, true); $('#on-join').disabled = false; }).on('close', onPeerLeft);
  room.on('video', showOpponentVideo).on('videoEnd', hideOpponentVideo);
  room.on('open', () => lobbyStatus('Connected. Waiting for the host to start…'));
  room.on('message', (msg) => { if (msg.t === 'start') beginVersus(room, 1, msg); });
  lobbyStatus('Looking for room…');
  try {
    await room.join(code);
  } catch (err) {
    lobbyStatus(err.message || String(err), true);
    $('#on-join').disabled = false;
    room.close();
    netUi.room = null;
  }
}

// This machine's input for one lockstep frame (10 numbers, see NetLockstep) plus the pending pause / rematch request.
function versusSample() {
  if (app.testInput) { // QA hook: scripted input arrays (the pause / rematch requests still ride along)
    const t = [...app.testInput(app.versus ? app.versus.slot : 0)];
    if (app.versus) { t[9] = (t[9] | app.versus.ctl) >>> 0; app.versus.ctl = 0; }
    return t;
  }
  const i = cameraPending() ? CAMERA_PENDING : handsOnly(app.cameraInput && app.cameraInput.active ? app.cameraInput.poll() : app.input.poll());
  const live = app.state === 'playing' || app.state === 'results';
  const f = live ? i : { status: 7, lean: 0, block: 0, punchMask: 0 };
  const ctl = app.versus ? app.versus.ctl : 0;
  if (app.versus) app.versus.ctl = 0;
  return [f.status, f.confidence ?? 1, f.lean || 0, f.leanForward || 0, f.block || 0, f.punchMask || 0, f.kickMask || 0,
    f.moveForward || 0, f.moveSide || 0, ctl, f.duck || 0];
}

async function beginVersus(room, slot, start) {
  // the lockstep object exists at once, so the other side's first frames are kept while the arena loads
  const Engine = start.rb ? NetRollback : NetLockstep; // rb: input delay of 2-4 frames + rollback (see net.js); otherwise the fixed-delay lockstep
  const lock = new Engine({ core: null, room, slot, delay: start.delay, sample: versusSample,
    onDesync: (f) => {
      app.hud.banner('NETWORK ERROR', 'bout desynced — return to the menu and start again', 8, 'bad');
      if (app.versus) app.versus.broken = true;
      console.error('desync at frame', f);
    } });
  app.versus = { room, slot, lock, ctl: 0, broken: false, started: false };
  app.viewSlot = slot;
  try {
    if (!app.loaded) {
      $('#online').hidden = true;
      $('#loading').hidden = false;
      await ensureWorld();
      $('#loading').hidden = true;
    }
  } catch (err) {
    console.error(err);
    leaveOnline();
    $('#loading').hidden = true;
    $('#menu').hidden = false;
    return;
  }
  lock.core = app.core;
  $('#online').hidden = true;
  startBout({ seed: start.seed, roundSeconds: start.roundSeconds });
  app.versus.started = true;
  room.startPings();
  startSendingVideo(room);
}

function netStep(dt) {
  const v = app.versus;
  if (!v || !v.started || v.broken) return;
  v.lock.update(dt);
}

function versusUi(snap) {
  const v = app.versus;
  let badge = document.getElementById('net-state');
  if (!badge) {
    badge = document.createElement('div');
    badge.id = 'net-state';
    badge.style.cssText = 'position:absolute;left:50%;top:calc(env(safe-area-inset-top,0px) + 74px);transform:translateX(-50%);padding:3px 10px;border-radius:4px;'
      + 'background:rgba(10,11,14,.7);font:700 12px/1.3 Inter,system-ui,sans-serif;letter-spacing:.06em;color:#9aa3ae;z-index:4;pointer-events:none';
    document.querySelector('#stage').appendChild(badge);
  }
  badge.hidden = false;
  const stalled = v.lock.stalled;
  if (stalled > 600 && !v.gaveUp) { v.gaveUp = true; onPeerLeft(); } // ten seconds without the other side's frames: gone
  badge.textContent = stalled > 20 ? 'WAITING FOR OPPONENT…' : `ONLINE · ${Math.round(v.room.rtt)} ms · response ${Math.round((v.lock.delay / 60) * 1000)} ms${v.sendingVideo ? ' · your opponent can see your camera' : ''}`;
  badge.style.color = stalled > 20 ? '#ff7a6b' : '#9aa3ae';
  $('#pause').hidden = snap.match.phaseName !== 'Paused';
  if (!$('#pause').hidden) {
    $('#resume').textContent = 'RESUME (both players required)';
  }
}

function versusRematchVisuals() {
  app.hud.hideResults();
  app.hud.resetTrail('p');
  app.hud.resetTrail('o');
  app.anim.player.outcome = app.anim.opponent.outcome = '';
  app.resultsShown = false;
  app.resultTimer = 0;
  app.lastPhase = '';
  app.intro = 3.2;
  resetStage();
  app.state = 'playing';
  $('#pause').hidden = true;
}

// ---------------------------------------------------------------- stage
// The rules core walks both fighters on the canvas (metres; core X = scene X, core Y = scene -Z) and keeps them facing
// each other. The "stage" is the fight line between them: its angle and midpoint, with the fighters at -+gap/2 on it.
// Everything on screen comes from the core: where the robots stand, how they circle, where a punch goes.
const stage = { theta: 0, cx: 0, cz: 0 };
function resetStage() { Object.assign(stage, { theta: 0, cx: 0, cz: 0 }); }
function stageDir() { return new THREE.Vector3(Math.cos(stage.theta), 0, -Math.sin(stage.theta)); }
function stageSide() { return new THREE.Vector3(Math.sin(stage.theta), 0, Math.cos(stage.theta)); }
function stagePoint(s, y = 0) { return new THREE.Vector3(stage.cx + Math.cos(stage.theta) * s, y, stage.cz - Math.sin(stage.theta) * s); }
function updateStage(snap) {
  const p = snap.player;
  const o = snap.opponent;
  // the stage line runs from the fighter the camera is behind (a) to the other one (b)
  const a = app.viewSlot === 1 ? o : p;
  const b = app.viewSlot === 1 ? p : o;
  stage.theta = Math.atan2(b.y - a.y, b.x - a.x);
  stage.cx = (p.x + o.x) / 2;
  stage.cz = -(p.y + o.y) / 2;
  const half = Math.hypot(o.x - p.x, o.y - p.y) / 2;
  a.position = -half; // along the fight line (camera, effects)
  b.position = half;
  // the current punch's line, in the puncher's own frame: along = forward, side = to its right
  for (const f of [p, o]) {
    const rx = f.aimX - f.x;
    const ry = f.aimY - f.y;
    f.aimAlong = rx * f.faceX + ry * f.faceY;
    f.aimSide = rx * f.faceY - ry * f.faceX;
  }
}
// The rules move a fighter instantly by a knock-back (or back to the engage distance after a knockdown); drawn as is, the
// robot teleports. Ordinary walking and lunging stay exact; whatever exceeds the possible speed of a step is drawn as a
// short slide (the excess is kept as an offset that dies out in ~0.1 s). Only the picture is touched, not the rules.
const JUMP_SPEED = 2.4; // m/s: faster than any walk, step-in or auto-close
function smoothJumps(snap, dt) {
  const vis = app.vis || (app.vis = {});
  for (const key of ['player', 'opponent']) {
    const f = snap[key];
    const v = vis[key] || (vis[key] = { x: f.x, y: f.y, ox: 0, oy: 0 });
    const dx = f.x - v.x;
    const dy = f.y - v.y;
    const dist = Math.hypot(dx, dy);
    const allowed = JUMP_SPEED * Math.max(dt, 1 / 120) + 0.004;
    if (dist > allowed) {
      const excess = (dist - allowed) / dist;
      v.ox -= dx * excess;
      v.oy -= dy * excess;
    }
    v.x = f.x;
    v.y = f.y;
    const decay = Math.exp(-Math.max(dt, 1 / 120) / 0.075);
    v.ox *= decay;
    v.oy *= decay;
    f.x += v.ox;
    f.y += v.oy;
  }
}

function placeFighters(snap) {
  const { player, opponent } = app.holders;
  player.face.position.copy(stagePoint(snap.player.position));
  opponent.face.position.copy(stagePoint(snap.opponent.position));
  player.face.rotation.y = stage.theta + (app.viewSlot === 1 ? Math.PI : 0);
  opponent.face.rotation.y = stage.theta + (app.viewSlot === 1 ? 0 : Math.PI);
}

// ---------------------------------------------------------------- camera
// The fight view: 2.7 m to the side of the player and 0.75 m behind; on a narrow screen further out and more behind the shoulder.
function fightCamera(px, n, sway) {
  const k = app.narrow || 0;
  return stagePoint(px - 0.75 - 1.1 * k, 1.62 + 0.25 * k).addScaledVector(n, 2.7 + 0.6 * k - sway);
}
function updateCamera(dt, snap) {
  const m = snap.match;
  const mine = app.viewSlot === 1 ? snap.opponent : snap.player;
  const px = mine.position;
  const other = app.viewSlot === 1 ? snap.player : snap.opponent;
  const ox = other.position;
  let pos;
  let look;
  if (app.intro > 0 && (m.phaseName === 'WaitingForPlayer' || m.phaseName === 'Countdown')) {
    app.intro -= dt;
    const a = 1 - Math.max(0, app.intro) / 3.2;
    const ang = -2.2 + 1.6 * a;
    pos = new THREE.Vector3(Math.cos(ang) * 4.2, 1.7 + 0.5 * (1 - a), -Math.sin(ang) * 4.2);
    look = new THREE.Vector3(0, 1.25, 0);
    if (app.intro < 0.9) { // the last second of the flyover eases into the fight view instead of cutting to it
      const w = Math.max(0, Math.min(1, 1 - Math.max(0, app.intro) / 0.9));
      const e = w * w * (3 - 2 * w);
      const downP = mine.stateName === 'KnockedDown' || mine.stateName === 'KnockedOut';
      const n = stageSide();
      const midP = (px + ox) / 2;
      pos.lerp(downP ? stagePoint(px - 0.4, 2.6).addScaledVector(n, 2.4) : fightCamera(px, n, 0), e);
      look.lerp(stagePoint(midP + 0.1, 1.04).addScaledVector(n, -0.1), e);
    }
  } else if (m.phaseName === 'MatchOver') {
    const t = performance.now() / 1000;
    const w = stagePoint(m.hasWinner ? (m.winner === app.viewSlot ? px : ox) : (px + ox) / 2);
    pos = new THREE.Vector3(w.x + Math.cos(t * 0.25) * 3.4, 1.8, w.z + Math.sin(t * 0.25) * 3.4);
    look = new THREE.Vector3(w.x, 1.3, w.z);
  } else {
    // three-quarter broadcast view from behind the player's right side: both robots in full, feet included
    const downP = mine.stateName === 'KnockedDown' || mine.stateName === 'KnockedOut';
    const sway = 0.18 * Math.max(-1, Math.min(1, -mine.dodge || 0));
    const n = stageSide();
    const mid = (px + ox) / 2;
    const downO = other.stateName === 'KnockedDown' || other.stateName === 'KnockedOut';
    if (downP) { // the player is on the canvas: the camera rises and keeps both the fallen robot and the one standing over it in frame
      pos = stagePoint(px - 1.1, 2.25).addScaledVector(n, 2.7);
      look = stagePoint(px - 0.05, 0.6);
    } else if (downO) {
      pos = stagePoint(px - 0.6, 2.0).addScaledVector(n, 2.8);
      look = stagePoint(ox + 0.25, 0.65);
    } else {
      pos = fightCamera(px, n, sway);
      look = stagePoint(mid + 0.1, 1.04).addScaledVector(n, -0.1 - sway * 0.3);
    }
    if (downP || downO) pos.sub(look).multiplyScalar(1 + 0.45 * (app.narrow || 0)).add(look); // a narrow screen steps back from the knockdown too
  }
  const k = 1 - Math.exp(-dt * (app.intro > 0 ? 6 : 4.5));
  app.camPos.lerp(pos, k);
  app.camLook.lerp(look, k);
  const s = app.shake.offset();
  app.camera.position.set(app.camPos.x + s.x, app.camPos.y + s.y, app.camPos.z + s.z);
  app.camera.lookAt(app.camLook);
  app.camera.rotateZ(s.roll);
  // punch-in: a heavy blow pulls the lens in by up to 4% and lets go in a fifth of a second
  app.punch = Math.max(0, (app.punch || 0) - dt * 5);
  const fov = (app.baseFov || 46) * (1 - 0.04 * Math.min(1, app.punch) * calm());
  if (Math.abs(fov - app.camera.fov) > 0.01) { app.camera.fov = fov; app.camera.updateProjectionMatrix(); }
  updateRingOcclusion(app.ring, app.camera.position, app.camLook, dt);
}

// ---------------------------------------------------------------- loop
// Camera control chosen but the camera not up yet: report "calibrating" (6), so the rules wait for the player instead of
// starting the countdown on a keyboard nobody is touching.
const CAMERA_PENDING = { status: 6, lean: 0, leanForward: 0, block: 0, punchMask: 0, kickMask: 0, confidence: 0 };
const cameraPending = () => !!app.cameraWanted && !(app.cameraInput && app.cameraInput.active);
// 1.8: the browser game is boxing with the hands. Elbows (punch bits 16, 32), kicks and knees (the kick mask) are dropped here, whatever
// produced them (the camera's leg detectors still run for the recordings); the bot throws none either (ApplyArcadeProfile in the core).
// "Effects: calm" (and the system's reduced-motion wish by default): 0 = no punch-in, no slow motion, a third of the shake
const calm = () => (settings.effects === 'calm' ? 0 : 1);
function handsOnly(f) {
  if (f.kickMask) f.kickMask = 0;
  if (f.punchMask & 48) f.punchMask &= ~48;
  return f;
}
function currentInput() {
  if (app.state !== 'playing') return { status: 7, lean: 0, block: 0, punchMask: 0 };
  if (cameraPending()) return CAMERA_PENDING;
  if (!(app.cameraInput && app.cameraInput.active)) return app.input.poll();
  const out = app.cameraInput.poll();
  if (LATENCY_TEST && out.punchMask) latencyFlash();
  return out;
}

// ?latency=1: the moment the game accepts a strike from the camera, the top-left corner flashes white for two frames and clicks. A phone
// filming the player and the screen at 60 fps then shows the whole delay: frames from the start of the movement to the flash
// (Tools/Build/Eval/latency_from_video.py counts them).
const LATENCY_TEST = new URLSearchParams(location.search).has('latency');
let latencyEl = null;
function latencyFlash() {
  if (!latencyEl) {
    latencyEl = document.createElement('div');
    latencyEl.style.cssText = 'position:fixed;left:0;top:0;width:min(18vw,180px);height:min(18vw,180px);background:#fff;z-index:50;pointer-events:none';
    document.body.appendChild(latencyEl);
  }
  latencyEl.hidden = false;
  app.sound.ui();
  requestAnimationFrame(() => requestAnimationFrame(() => { latencyEl.hidden = true; }));
}
if (LATENCY_TEST) {
  const warn = document.createElement('div');
  warn.textContent = 'Latency measurement mode: the top-left corner flashes white for every accepted strike. Close this page if the flashes cause discomfort.';
  warn.style.cssText = 'position:fixed;left:50%;bottom:12px;transform:translateX(-50%);z-index:50;max-width:92vw;padding:8px 14px;border-radius:6px;background:rgba(10,11,14,.9);color:#ffb020;font:600 13px Inter,system-ui,sans-serif;pointer-events:none';
  document.body.appendChild(warn);
}
app.currentInput = currentInput;

// One simulation + animation step (no rendering).
function step(dt, input, now) {
  if (app.state === 'paused') return; // frozen frame behind the pause panel
  if (app.state !== 'menu' && app.state !== 'collect') {
    if (app.versus) netStep(dt); else app.core.frame(dt, handsOnly(input)); // every source of input passes the hands-only rule
    const snap = app.core.snapshot();
    smoothJumps(snap, dt);
    if (app.versus) versusUi(snap);
    const ev = app.core.drainEvents();
    for (const e of ev.combat) onCombat(e, snap);
    for (const e of ev.match) onMatch(e, snap);
    tutorialStep(dt, snap);
    const phase = snap.match.phaseName;
    if (app.vsCardFor >= 0 && phase !== 'WaitingForPlayer' && phase !== 'Countdown') { $('#vs-card').hidden = true; app.vsCardFor = -1; }
    if (phase === 'Fighting' || phase === 'Training') {
      app.helpTime = (app.helpTime || 0) + dt;
      if (app.helpTime > 15) $('#help').classList.add('dim'); // the keys stay readable but leave the ring alone
    }
    if (phase !== app.lastPhase) {
      if (PHASE_LABEL[phase] && phase !== 'Paused') app.hud.banner(PHASE_LABEL[phase], app.training ? 'training' : '', 1.2);
      app.lastPhase = phase;
    }
    if (app.resultTimer > 0) {
      app.resultTimer -= dt;
      if (app.resultTimer <= 0 && !app.resultsShown) {
        app.resultsShown = true;
        showResults(snap);
        app.state = 'results';
      }
    }
    // hit-stop: a few frames of frozen animation sell the impact (visual only; the rules keep running)
    let animDt = dt;
    if (app.hitStop > 0) {
      app.hitStop -= dt;
      animDt = dt * 0.15;
    } else if (app.slowmo > 0) { // a knockdown plays at a third of the speed for a moment (animation only)
      app.slowmo -= dt;
      animDt = dt * 0.35;
    }
    const gap = snap.match.gap;
    const ctx = { gap, phase };
    updateStage(snap);
    placeFighters(snap);
    app.anim.player.update(animDt, snap.player, ctx);
    if (!app.training) app.anim.opponent.update(animDt, snap.opponent, ctx);
    app.holders.player.tilt.rotation.z = app.anim.player.fall * 1.42;   // all the way down onto the back
    app.holders.opponent.tilt.rotation.z = app.anim.opponent.fall * 1.42;
    app.bag.group.position.copy(stagePoint(snap.opponent.position + 0.1));
    app.bag.update(dt);
    app.sparks.update(dt);
    app.shake.update(dt);
    app.hud.update(snap, dt, app.training, app.roundLength || 90);
    updateCamera(dt, snap);
  } else {
    if (app.portraits === undefined && !app.debugNoRender && app.state === 'menu') {
      try { app.portraits = renderPortraits() || undefined; } catch (err) { app.portraits = null; console.error(err); }
      if (app.portraits) { renderLadder(); if (app.vsCardFor >= 0) showVsCard(app.vsCardFor); }
    }
    const t = now / 1000;
    resetStage();
    placeFighters({ player: { position: -0.675 }, opponent: { position: 0.675 } });
    const r = menuFoe();
    if (app.state === 'menu' && app.menuFoeShown !== r) { // the next opponent's frame and paint stand in the ring
      useOpponent(r >= 0 ? LADDER[r] : null);
      app.rigs.opponent.root.visible = settings.mode !== 'training';
      app.bag.group.visible = settings.mode === 'training';
      app.bag.group.position.copy(stagePoint(0.775));
      app.menuFoeShown = r;
    }
    const showcase = app.state === 'menu' && showcaseOn();
    app.holders.player.face.visible = !showcase;
    if (showcase) {
      // three-quarter view of the opponent from the player's corner; the look point slides left so that he stands in the middle of the
      // free part of the screen, right of the sidebar
      const o = stagePoint(0.675);
      const a = 0.42 + 0.07 * Math.sin(t * 0.17);
      const d = 3.0 + 0.12 * Math.sin(t * 0.11);
      app.camera.position.set(o.x - Math.cos(a) * d, 1.48, o.z - Math.sin(a) * d); // his right-front (see renderPortraits)
      const look = new THREE.Vector3(o.x, 1.18, o.z);
      const fwd = look.clone().sub(app.camera.position).normalize();
      const right = new THREE.Vector3().crossVectors(fwd, new THREE.Vector3(0, 1, 0)).normalize();
      const edge = app.menuEdge || 0.34; // the sidebar's right edge, as a share of the width
      const want = edge + ((app.menuPlate || 1) - edge) / 2;
      const tanH = Math.tan(THREE.MathUtils.degToRad(app.camera.fov / 2)) * app.camera.aspect;
      look.addScaledVector(right, -(want - 0.5) * 2 * d * tanH);
      app.camera.lookAt(look);
      updateRingOcclusion(app.ring, app.camera.position, { x: o.x, y: 1.1, z: o.z }, dt);
    } else {
      // slow orbit around the ring
      app.camera.position.set(Math.cos(t * 0.08) * 6.5, 2.4, Math.sin(t * 0.08) * 6.5);
      app.camera.lookAt(0, 1.0, 0);
      updateRingOcclusion(app.ring, app.camera.position, { x: 0, y: 1, z: 0 }, dt);
    }
    app.anim.player.update(dt, IDLE, { gap: 1.35, phase: 'Menu' });
    app.anim.opponent.update(dt, IDLE, { gap: 1.35, phase: 'Menu' });
  }
}

// F3 (or ?stats=1 in the address, for phones): numbers for a bug report - frame rate of the game, and per camera the detector's rate, time per detection and whether it runs
// in a Web Worker; with two cameras also the fusion state.
const perfView = { on: PAGE_QUERY.has('stats'), el: null, frames: 0, at: performance.now(), fps: 0, worst: 0, lastDt: 0 };
function perfOverlay(now, raw) {
  const pv = perfView;
  pv.frames++;
  pv.worst = Math.max(pv.worst, raw * 1000);
  if (!pv.on) return;
  if (now - pv.at < 500) return;
  pv.fps = (pv.frames * 1000) / (now - pv.at);
  const worst = pv.worst;
  pv.frames = 0;
  pv.at = now;
  pv.worst = 0;
  if (!pv.el) {
    pv.el = document.createElement('pre');
    pv.el.style.cssText = 'position:absolute;left:8px;bottom:8px;margin:0;padding:6px 9px;border-radius:5px;background:rgba(0,0,0,.72);color:#9ef0b0;font:600 11px/1.35 ui-monospace,Consolas,monospace;z-index:20;pointer-events:none;white-space:pre';
    document.querySelector('#stage').appendChild(pv.el);
  }
  const lines = [`game: ${pv.fps.toFixed(0)} fps, slowest frame ${worst.toFixed(0)} ms, scale ${Math.round(resScale * 100)}%`];
  const c = app.cameraInput;
  if (c && c.stats) {
    const st = c.stats();
    lines.push(`camera 1: ${st.fps.toFixed(0)} fps, tracking ${st.inferMs.toFixed(0)} ms, ${st.mode}, model ${st.model}`);
    for (const [k, t] of Object.entries(st.taps)) lines.push(`phone ${k}: ${t.fps.toFixed(0)} fps, ${t.inferMs.toFixed(0)} ms, ${t.mode}`);
    if (st.fusion) lines.push(`fusion: ${st.fusion.mode}, second camera contribution ${Math.round((st.fusion.blend || 0) * 100)}%, ${st.second}${st.secondReason ? ` (${st.secondReason})` : ''}, offset ${st.fusion.offsetMs.toFixed(0)} ms, difference ${st.fusion.rmsCm === null ? '-' : st.fusion.rmsCm.toFixed(1) + ' cm'}${st.hold ? ', WAITING FOR THE FIRST PHONE' : ''}`);
    if (st.light !== null && st.light !== undefined) lines.push(`frame center brightness: ${st.light} %`);
    lines.push('F4 — save the last 25 s of skeleton tracking for analysis');
  }
  pv.el.textContent = lines.join('\n');
}
window.addEventListener('keydown', (e) => {
  if (e.code === 'F3') { e.preventDefault(); perfView.on = !perfView.on; if (perfView.el) perfView.el.hidden = !perfView.on; }
  // F4: save the last 25 s of the camera's skeleton numbers for a bug report (Alt+F4 stays "close the window")
  if (e.code === 'F4' && !e.altKey && app.cameraInput && app.cameraInput.saveTrace) { e.preventDefault(); app.cameraInput.saveTrace().catch((err) => console.error(err)); }
});

let last = performance.now();
function frame(now) {
  requestAnimationFrame(frame);
  const raw = (now - last) / 1000;
  perfOverlay(now, raw);
  sampleFps(raw);
  const dt = Math.min(0.1, raw);
  last = now;
  if (!app.loaded || app.frozen) return;
  if (raw < 0.5) adaptResolution(raw); // real frame time (not the clamped step); skip stalls such as a tab switch
  step(dt, currentInput(), now);
  app.renderer.render(app.scene, app.camera);
}

// Test hook: advance `seconds` in fixed 1/60 s steps with a given input (function of the step index), then render.
app.debugAdvance = (seconds, inputFn = () => ({ status: 7, lean: 0, block: 0, punchMask: 0 })) => {
  app.frozen = true;
  const n = Math.max(1, Math.round(seconds * 60));
  for (let i = 0; i < n; i++) step(1 / 60, inputFn(i), performance.now());
  if (app.debugCamera) app.debugCamera(app.camera, stagePoint, stageSide());
  if (app.debugNoRender) app.scene.updateMatrixWorld(true); // measuring tests (Tests/Web/selfcheck.js): poses only, no picture
  else app.renderer.render(app.scene, app.camera);
  const s = app.core.snapshot();
  return { phase: s.match.phaseName, p: s.player.stateName + '/' + s.player.stageName, o: s.opponent.stateName + '/' + s.opponent.stageName,
    ph: s.player.health, oh: s.opponent.health, round: s.match.round, gap: s.match.gap, theta: +stage.theta.toFixed(3),
    steps: [app.anim.player.steps, app.anim.opponent.steps] };
};

const IDLE = { kind: 0, legSlow: 0, stateName: 'Guard', stageName: 'None', blocking: 0, dodge: 0, lean: 0, gassedTicksLeft: 0, stamina: 100, maxStamina: 100, hand: 0,
  stageAlpha: 0, headOffset: 0, zone: 0, speedForward: 0, speedSide: 0 };

// ---------------------------------------------------------------- menu wiring
// The first screen is one button. What it will start is one line under it (a click opens the settings).
const LEVEL_LABEL = ['Easy opponent', 'Normal opponent', 'Hard opponent'];
const MODE_LABEL = { bout: 'bout 3 × 90 s', short: 'bout 3 × 45 s', training: 'punching bag, no timer' };
function syncMenu() {
  for (const g of document.querySelectorAll('[data-group]')) {
    const key = g.dataset.group;
    if (!(key in settings)) continue;
    for (const b of g.querySelectorAll('button')) b.classList.toggle('sel', String(settings[key]) === b.dataset.value);
  }
  // (how to play is not a setting to read here any more: the two buttons above this line say it, camera first)
  const ctl = CAMERA_READY ? '' : ` · ${TOUCH ? 'touch' : 'keyboard'}`;
  const r = career.current();
  const who = settings.level < 0 ? `Bout ${r + 1} of ${LADDER.length}: ${LADDER[r].name}, ${LADDER[r].title}` : LEVEL_LABEL[settings.level] || '';
  $('#menu-now').textContent = `${settings.mode === 'training' ? '' : `${who} · `}${MODE_LABEL[settings.mode] || ''}${ctl}`;
  renderLadder();
  syncMenuFoe();
  requestAnimationFrame(measureMenuEdge);
  $('#profile').hidden = !(rating.enabled && (rating.nick || boutsDone() >= 1));
}

// The camera is in every build of the website (not in the artifact) and needs a browser that gives out a camera at all.
const CAMERA_READY = typeof CameraInput !== 'undefined' && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
// camera: true = the body in front of the camera (the phone as the camera if that is what the settings say), false = keys / touch
function pickControl(camera) {
  const now = controlKind() === 'camera';
  if (camera === now) return;
  settings.control = camera ? 'camera' : 'keys';
  saveSettings();
  syncMenu();
}

// "ENTER THE RING" and the menu links. The click also takes the screen (setting; not in automated browsers) and, for a new player, the tutorial.
async function goRing(where, opts = {}) {
  track('cta_click', { where, mode: settings.mode, control: settings.control });
  if ($('#start').disabled) return;
  $('#cam-note').hidden = true;
  if (settings.fsStart && !navigator.webdriver && !document.fullscreenElement && document.documentElement.requestFullscreen) {
    document.documentElement.requestFullscreen().catch(() => {}); // must run inside the click, before any await
  }
  app.sound.start();
  if (!app.loaded) {
    $('#start').disabled = true; $('#start-cam').disabled = true;
    $('#menu').hidden = true;
    $('#loading').hidden = false;
    try {
      await ensureWorld();
    } catch (err) {
      console.error(err);
      $('#start').disabled = false; $('#start-cam').disabled = false;
      $('#loading').hidden = true;
      $('#menu').hidden = false;
      const note = $('#menu-load');
      note.hidden = false;
      note.textContent = `Could not start: ${err.message}`;
      return;
    }
    $('#start').disabled = false; $('#start-cam').disabled = false;
    $('#loading').hidden = true;
  }
  const auto = !tutorialSeen() && settings.mode !== 'training' && (!navigator.webdriver || globalThis.IRONECHO_FORCE_TUTORIAL);
  if (opts.tutorial || (opts.tutorial === undefined && auto)) startTutorial(where);
  else startBout();
}

function wireMenu() {
  const pick = (group, key, cast = (v) => v) => {
    for (const b of document.querySelectorAll(`[data-group="${group}"] button`)) {
      b.classList.toggle('sel', String(settings[key]) === b.dataset.value);
      b.addEventListener('click', () => {
        settings[key] = cast(b.dataset.value);
        saveSettings();
        for (const o of document.querySelectorAll(`[data-group="${group}"] button`)) o.classList.toggle('sel', o === b);
        app.sound.ui();
        syncMenu();
      });
    }
  };
  pick('level', 'level', Number);
  pick('mode', 'mode');
  pick('stance', 'stance');
  for (const b of document.querySelectorAll('[data-group="stance"] button')) {
    b.addEventListener('click', () => { if (app.cameraInput) app.cameraInput.southpaw = southpaw(); });
  }
  pick('quality', 'quality');
  for (const b of document.querySelectorAll('[data-group="quality"] button')) b.addEventListener('click', applyQuality);
  // the phone camera needs the Windows app's local server (it relays the phone's frames)
  const phoneBtn = document.querySelector('[data-group="control"] button[data-value="phone"]');
  if (phoneBtn) phoneBtn.hidden = location.hostname !== '127.0.0.1';
  if (settings.control === 'phone' && (!phoneBtn || phoneBtn.hidden)) settings.control = 'keys';
  pick('control', 'control');
  pick('tracking', 'tracking');
  pick('camera2', 'camera2');
  pick('fsStart', 'fsStart', (v) => v === 'true');
  pick('effects', 'effects');
  // the second camera needs the phone page next to the game (the public site and the Windows app have it) and a webcam game
  const cam2 = document.querySelector('[data-group="camera2"]');
  const syncCam2 = () => { if (cam2) cam2.hidden = !(LAB && settings.control === 'camera' && globalThis.IRONECHO_DEPS && globalThis.IRONECHO_DEPS.phonePage); };
  for (const b of document.querySelectorAll('[data-group="control"] button')) b.addEventListener('click', syncCam2);
  syncCam2();
  // Camera first (1.9.1): the big button is the fight with the body in front of the webcam, the small one under it is the way in
  // without a camera. Each does what it says whatever was played last; the "Controls" setting only picks webcam or phone.
  $('#start-cam').hidden = !CAMERA_READY;
  $('#start').classList.toggle('go-big', !CAMERA_READY);
  $('#start').classList.toggle('go-alt', CAMERA_READY);
  if (CAMERA_READY) $('#start').textContent = TOUCH ? 'NO CAMERA — ON-SCREEN BUTTONS' : 'NO CAMERA — KEYBOARD';
  if (TOUCH) $('#start-cam small').textContent = 'with your phone camera: place it 2 m away and punch with your hands';
  $('#how-fold').hidden = !CAMERA_READY; // a build without the camera shows the keys
  $('#keys-fold').open = !CAMERA_READY;
  $('#start-cam').addEventListener('click', () => { pickControl(true); goRing('camera-main'); });
  $('#start').addEventListener('click', () => { if (CAMERA_READY) pickControl(false); goRing('menu'); });
  $('#to-tutorial').addEventListener('click', () => goRing('tutorial-link', { tutorial: true }));
  $('#menu-now').addEventListener('click', () => { const d = $('#menu-settings'); d.open = true; d.scrollIntoView({ block: 'nearest' }); });
  if (globalThis.IRONECHO_OPEN_SETTINGS) $('#menu-settings').open = true; // tests pick settings directly
  $('#resume').addEventListener('click', resumeBout);
  wireFeedback();
  if (PAGE_DEPS.privacyPage) { $('#privacy-link').href = PAGE_DEPS.privacyPage; $('#privacy-link').hidden = false; } // the website only
  // 1.11: the camera's set-up from scratch without leaving the bout (moved the laptop, the light changed, stepped back): the rules
  // stay paused while the camera calibrates and the bout goes on by itself once it is done (the core resumes when the input is ready)
  $('#recal').addEventListener('click', () => {
    if (!(app.cameraInput && app.cameraInput.active)) return;
    app.cameraInput.recalibrate();
    track('camera_step', { step: 'recalibrate' });
    resumeBout();
  });
  $('#restart').addEventListener('click', () => startBout(null, app.boutCfg));
  $('#to-menu').addEventListener('click', toMenu);
  $('#rematch').addEventListener('click', () => {
    track('rematch', {});
    startBout(null, app.boutCfg && app.boutCfg.rung >= 0 ? { mode: app.boutCfg.mode, level: -1 } : app.boutCfg);
  });
  $('#res-up').addEventListener('click', () => {
    settings.level = Math.min(2, ((app.boutCfg && app.boutCfg.level) || 0) + 1);
    saveSettings();
    syncMenu();
    track('rematch', { up: settings.level });
    startBout(null, { mode: app.boutCfg ? app.boutCfg.mode : settings.mode, level: settings.level });
  });
  $('#to-online').addEventListener('click', openLobby);
  $('#on-back').addEventListener('click', closeLobby);
  $('#on-video').checked = settings.shareVideo !== false;
  $('#on-video').addEventListener('change', () => { settings.shareVideo = $('#on-video').checked; saveSettings(); });
  $('#on-create').addEventListener('click', createRoom);
  $('#on-join').addEventListener('click', () => joinRoom($('#on-input').value));
  $('#on-input').addEventListener('keydown', (e) => { if (e.code === 'Enter') { e.preventDefault(); e.stopPropagation(); joinRoom($('#on-input').value); } });
  $('#on-input').addEventListener('input', () => { $('#on-input').value = NET_NORMALIZE_CODE($('#on-input').value); });
  $('#res-menu').addEventListener('click', toMenu);
  $('#sound').addEventListener('click', () => {
    app.sound.setEnabled(!app.sound.enabled);
    $('#sound').textContent = app.sound.enabled ? 'Sound: on' : 'Sound: off';
  });
  const teleBtn = $('#tele');
  if (teleBtn) {
    const syncTele = () => { teleBtn.hidden = !tele || !tele.endpoint; teleBtn.textContent = tele && tele.enabled ? 'Analytics: on' : 'Analytics: off'; };
    teleBtn.addEventListener('click', () => { if (tele) tele.setEnabled(!tele.enabled); syncTele(); });
    syncTele();
  }
  $('#pause-btn').addEventListener('click', togglePause);
  for (const b of document.querySelectorAll('.fs-toggle')) b.addEventListener('click', toggleFullscreen);
  syncMenu();
  document.addEventListener('visibilitychange', () => { if (document.hidden) autoPause(); });
  window.addEventListener('blur', autoPause);
  // Enter: into the ring from the menu, rematch from the results; Esc on the results: back to the menu.
  window.addEventListener('keydown', (e) => {
    if (e.repeat) return;
    const visible = (id) => !$(id).hidden;
    if (e.code === 'Enter' || e.code === 'NumpadEnter') {
      if (visible('#menu') && !$('#start').disabled) { e.preventDefault(); $('#start').click(); } // a key was pressed: the bout on keys
      else if (app.state === 'results' && visible('#results')) { e.preventDefault(); startBout(null, app.boutCfg); }
      else if (visible('#online')) { e.preventDefault(); }
    } else if (e.code === 'Escape' && app.state === 'results' && visible('#results')) {
      e.preventDefault();
      toMenu();
    }
  });
}

// claude.ai artifact: offer the self-contained webcam build (published next to the page) through `downloads`.
async function offerCameraDownload() {
  if (typeof CameraInput !== 'undefined') return; // this is already the camera build
  const host = globalThis.claude;
  if (!host || typeof host.use !== 'function') return;
  let downloads = null;
  try {
    downloads = await host.use('downloads');
  } catch {
    downloads = null;
  }
  if (!downloads) return;
  $('#cam-offer').hidden = false;
  $('#cam-dl').addEventListener('click', async () => {
    const note = $('#cam-dl-note');
    try {
      $('#cam-dl').disabled = true;
      const res = await fetch('IronEcho-Camera.html');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      await downloads.save({ filename: 'IronEcho-Camera.html', data: blob });
      note.textContent = 'Saved. Double-click the file to open it in Chrome or Edge, allow camera access, and stand 2–3 m from the screen.';
    } catch (err) {
      const code = err && err.code;
      note.textContent = code === 'declined' ? 'Download canceled.'
        : code === 'extension_not_enabled' || code === 'rejected_extension' ? 'This browser cannot save the HTML file.'
          : `Failed: ${(err && err.message) || err}`;
    } finally {
      $('#cam-dl').disabled = false;
    }
  });
}

wireMenu();
wireRating();
offerCameraDownload();
// a link with ?room=CODE opens the lobby and joins that room
{
  const room = new URLSearchParams(location.search).get('room');
  if (room) { openLobby(); joinRoom(room); }
}
// ?collect=1: Collection Mode (collect.js): a guided recording of strikes for tuning the camera; no bout
if (new URLSearchParams(location.search).has('collect') && typeof CollectMode !== 'undefined' && typeof CameraInput !== 'undefined') {
  $('#menu').hidden = true;
  app.state = 'collect';
  app.collect = new CollectMode({
    stage: $('#stage'), version: PAGE_DEPS.version || '', onEvent: track,
    makeCamera: async () => {
      const cam = new CameraInput('webcam', { model: settings.tracking, onEvent: track });
      app.cameraInput = cam;
      await cam.start();
      return cam;
    },
  });
  app.collect.start();
}
// ?start=1 (the landing page's "Play"): straight into the ring once the arena is loaded, no menu
// 1.14: opening the game IS the fight: no menu first. The robot bout starts with the camera (keys where there is no camera); the menu is
// one press of Pause away, or /play/?menu=1. Automated browsers (the tests) keep the menu first unless they ask with ?start=.
const AUTO_START = !PAGE_QUERY.has('start') && !PAGE_QUERY.has('menu') && !navigator.webdriver;
if ((PAGE_QUERY.has('start') || AUTO_START) && !app.collect && !PAGE_QUERY.has('room')) {
  const q = new URLSearchParams(location.search);
  q.delete('start');
  history.replaceState(null, '', location.pathname + (q.toString() ? `?${q}` : '') + location.hash);
  // no click on this page yet, so the browser keeps the sound off: the first key or touch turns it on
  const unlock = () => { app.sound.start(); window.removeEventListener('keydown', unlock, true); window.removeEventListener('pointerdown', unlock, true); };
  window.addEventListener('keydown', unlock, true);
  window.addEventListener('pointerdown', unlock, true);
  const how = PAGE_QUERY.get('start') || (CAMERA_READY ? 'camera' : 'keys'); // camera | keys | 1 (as played last)
  if (how === 'camera' || how === 'keys') pickControl(how === 'camera' && CAMERA_READY);
  ensureWorld().then(() => { if (app.state === 'menu' && !$('#menu').hidden) goRing(how === 'camera' ? 'landing-camera' : 'landing', { tutorial: false }); }).catch(() => {});
}
ensureWorld().catch((err) => {
  console.error(err);
  const note = $('#menu-load');
  note.hidden = false;
  note.textContent = `Could not load the arena: ${err.message}`;
});
requestAnimationFrame(frame);
globalThis.IRONECHO_APP = app; // for tests and the camera module
app.tele = tele; app.feedbackAsk = feedbackAsk; // tests: the results-screen question
// Windows app (Tools/Build/Desktop): its local server keeps running while the page is open.
if (location.hostname === '127.0.0.1') setInterval(() => { fetch('/__ironecho').catch(() => {}); }, 3000);
