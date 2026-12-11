// First-visit tutorial and the one tip on the results screen. The tutorial runs in training mode (the heavy bag) and
// checks each step against what the rules core really did (combat events and the player's snapshot), so it works the
// same with keys, touch or the camera; only the hint text differs. After the last step the page starts a short Easy bout.

const TUT_KIND = { straight: 0, hook: 4 };

// control: 'keys' | 'touch' | 'camera'; a step without text for a control is skipped for it (touch has no footwork)
export const TUTORIAL_STEPS = [
  { id: 'jab', title: 'JAB', need: 2, keys: 'Press J', touch: 'Tap JAB', camera: 'Extend your left arm sharply toward the screen',
    hint: 'A quick left straight: long reach, low stamina cost.',
    event: (e) => e.typeName === 'AttackStarted' && e.kind === TUT_KIND.straight && e.hand === 0 },
  { id: 'cross', title: 'CROSS', need: 2, keys: 'Press K', touch: 'Tap CROSS', camera: 'Extend your right arm toward the screen',
    hint: 'A right straight: stronger than a jab, but slower to recover.',
    event: (e) => e.typeName === 'AttackStarted' && e.kind === TUT_KIND.straight && e.hand === 1 },
  { id: 'block', title: 'BLOCK', hold: 0.45, keys: 'Hold Space', touch: 'Hold BLOCK', camera: 'Raise both fists to your face and hold',
    hint: 'Blocking stops straights and hooks, but drains stamina.',
    event: (e) => e.typeName === 'BlockStarted', snap: (p) => p.blocking > 0.5 },
  { id: 'slip', title: 'SLIP', need: 2, keys: 'Press Q or E', touch: 'Tap ◀ or ▶', camera: 'Lean sideways without stepping',
    hint: 'Move at the last moment, when the opponent\'s visor flashes.',
    event: (e) => e.typeName === 'DodgeStarted' },
  { id: 'hook', title: 'HOOK', need: 1, keys: 'Press U', touch: 'Tap HOOK', camera: 'Left hook: elbow out, swing your fist in an arc',
    hint: 'A hook follows a slip. Your strongest punch at close range.',
    event: (e) => e.typeName === 'AttackStarted' && e.kind === TUT_KIND.hook },
  { id: 'step', title: 'STEP', distance: 0.25, keys: 'W — forward, S — back', camera: 'Lean toward the screen — your fighter steps forward',
    hint: 'Too far and punches fall short; too close and they get smothered. Use footwork to keep your distance.' },
];

export const TUTORIAL_KEY = 'ironecho.tutorial'; // 'done' | 'skipped'

// 1.11: for a southpaw (right hand forward) the camera texts name the other hand: "left" <-> "right"
const HAND_SWAP = { left: 'right', right: 'left' };
// (no look-behind in the pattern: Safari before 16.4 rejects it, and a syntax error here would stop the whole game)
export const mirrorHands = (text) => text.replace(/(^|[^a-z])(left|right)(?![a-z])/gi, (_, pre, w) => {
  const m = HAND_SWAP[w.toLowerCase()];
  return pre + (w[0] === w[0].toUpperCase() ? m[0].toUpperCase() + m.slice(1) : m);
});

export class Tutorial {
  // root: the element to draw into (null in tests); onDone/onSkip: called once; onStep(i): a step was passed
  constructor({ control = 'keys', root = null, onDone = () => {}, onSkip = () => {}, onStep = () => {}, slot = 0, southpaw = false } = {}) {
    this.control = control;
    this.southpaw = southpaw && control === 'camera';
    this.steps = TUTORIAL_STEPS.filter((s) => s[control]);
    this.slot = slot;
    this.index = 0;
    this.count = 0;
    this.held = 0;
    this.from = null;
    this.stepTime = 0;
    this.time = 0;
    this.finished = false;
    this.outcome = '';
    this.onDone = onDone;
    this.onSkip = onSkip;
    this.onStep = onStep;
    this.el = root ? this._ui(root) : null;
    this._render();
  }

  get step() { return this.steps[this.index] || null; }

  // core combat events (main.js passes every one of them)
  onCombat(e) {
    const s = this.step;
    if (this.finished || !s || !s.event || e.actor !== this.slot) return;
    if (!s.event(e)) return;
    if (s.hold) { this._pass(); return; }
    this.count++;
    this._render();
    if (this.count >= (s.need || 1)) this._pass();
  }

  // every simulation step while the training phase runs
  update(dt, snap) {
    if (this.finished) return;
    this.time += dt;
    this.stepTime += dt;
    const s = this.step;
    if (!s) return;
    const p = this.slot === 1 ? snap.opponent : snap.player;
    if (s.snap) {
      this.held = s.snap(p) ? this.held + dt : 0;
      if (this.held >= s.hold) { this._pass(); return; }
    }
    if (s.distance) {
      if (!this.from) this.from = { x: p.x, y: p.y };
      if (Math.hypot(p.x - this.from.x, p.y - this.from.y) >= s.distance) { this._pass(); return; }
    }
    if (this.el) this.el.next.hidden = this.stepTime < 12; // a step that will not register (camera) must not lock the player in
  }

  // "Next": move on without the step
  next() { if (!this.finished) this._pass(true); }

  skip() {
    if (this.finished) return;
    this.finished = true;
    this.outcome = 'skipped';
    this._render();
    this.onSkip(this.index);
  }

  destroy() { if (this.el) this.el.root.remove(); this.el = null; }

  _pass(forced = false) {
    this.onStep(this.index, forced);
    this.index++;
    this.count = 0;
    this.held = 0;
    this.from = null;
    this.stepTime = 0;
    if (this.index >= this.steps.length) {
      this.finished = true;
      this.outcome = 'done';
      this._render();
      this.onDone();
      return;
    }
    this._render();
  }

  _ui(root) {
    const box = document.createElement('div');
    box.id = 'tut';
    box.innerHTML = '<span class="tut-n"></span><b class="tut-t"></b><div class="tut-do"></div><small class="tut-h"></small>'
      + '<div class="tut-dots"></div><div class="tut-btns"><button type="button" class="linkish tut-next" hidden>Next</button>'
      + '<button type="button" class="linkish tut-skip">Skip tutorial</button></div>';
    root.appendChild(box);
    const el = { root: box, n: box.querySelector('.tut-n'), t: box.querySelector('.tut-t'), do: box.querySelector('.tut-do'),
      h: box.querySelector('.tut-h'), dots: box.querySelector('.tut-dots'), next: box.querySelector('.tut-next') };
    box.querySelector('.tut-skip').addEventListener('click', () => this.skip());
    el.next.addEventListener('click', () => this.next());
    return el;
  }

  _render() {
    const el = this.el;
    if (!el) return;
    if (this.finished) {
      el.root.classList.add('done');
      el.n.textContent = 'TUTORIAL';
      el.t.textContent = this.outcome === 'done' ? 'READY!' : 'SKIPPED';
      el.do.textContent = this.outcome === 'done' ? 'Next: a short bout with an easy opponent' : '';
      el.h.textContent = '';
      el.next.hidden = true;
      el.root.querySelector('.tut-skip').hidden = true;
      return;
    }
    const s = this.step;
    el.root.classList.remove('done');
    el.n.textContent = `TUTORIAL · ${this.index + 1} of ${this.steps.length}`;
    el.t.textContent = s.title;
    const left = (s.need || 1) - this.count;
    const say = (x) => (this.southpaw ? mirrorHands(x) : x);
    el.do.textContent = say(s[this.control]) + (s.need > 1 && left > 0 ? ` · ${left} more` : '');
    el.h.textContent = say(s.hint);
    el.dots.textContent = '';
    this.steps.forEach((_, i) => { const d = document.createElement('i'); if (i < this.index) d.className = 'on'; else if (i === this.index) d.className = 'now'; el.dots.append(d); });
  }
}

// ---------------------------------------------------------------- the results screen: one tip from what went wrong
// st: what the page counted during the bout (main.js boutStats): { taken: {straight, hook, upper, body, kick, elbow, knee},
// counters, whiffs, smothered, gassed }; me / foe: the fighters' snapshots at the end; won: true / false / null (draw).
export function resultTip(st, me, foe, { won = null, level = 0, camera = false, southpaw = false } = {}) {
  const k = (keys, cam) => (camera ? (southpaw ? mirrorHands(cam) : cam) : keys);
  const taken = st.taken || {};
  const hits = Object.values(taken).reduce((a, b) => a + b, 0);
  const acc = me.thrown > 0 ? me.landed / me.thrown : 0;
  const top = Object.entries(taken).sort((a, b) => b[1] - a[1])[0] || ['', 0];
  if (won === false && top[0] === 'hook' && top[1] >= 4) return k('Hooks follow slips: duck (C) or block (Space) against a hook.', 'Hooks follow slips: duck down or keep your fists by your face.');
  if (won === false && top[0] === 'upper' && top[1] >= 3) return k('Slip (Q / E) to avoid an uppercut: half its damage gets through your guard.', 'Lean sideways to avoid an uppercut: half its damage gets through your guard.');
  if ((st.counters || 0) >= 3) return 'You got countered: strike just after the opponent punches, not during their wind-up.';
  if ((st.whiffs || 0) >= 5) return k('Many punches fell short: step forward (W) before throwing a combo.', 'Many punches fell short: lean toward the screen to move closer before striking.');
  if ((st.smothered || 0) >= 4) return k('Too close — punches get smothered. Take half a step back (S) or throw an uppercut (N / M).', 'Too close — punches get smothered. Lean back or throw an uppercut.');
  if ((st.gassed || 0) >= 1) return 'You ran out of stamina: pause between combos. Stamina recovers while you are not punching.';
  if (won === false && hits >= 10 && (me.blocksMade || 0) + (me.dodgesMade || 0) < 4) return k('Defend: Space to block; Q / E to slip as the opponent\'s visor flashes.', 'Defend: fists to your face to block; lean sideways to slip as the opponent\'s visor flashes.');
  if (me.thrown >= 15 && acc < 0.25) return 'Low accuracy: strike after the opponent misses or hits your guard — that is when they are open.';
  if (won === true && level < 2) return 'Clean work. Try a stronger opponent.';
  if (won === true) return 'You beat the hard bot. Try ranked bouts and online duels next.';
  if ((foe.blocksMade || 0) >= 8) return k('Your opponent blocks often: an uppercut (N / M) deals half damage through the guard; a body shot (Shift) goes around it.', 'Your opponent blocks often: uppercuts deal half damage through the guard.');
  return k('A jab-jab-cross combo (J J K) breaks the guard more often than single punches.', 'A left-left-right combo breaks the guard more often than single punches.');
}
