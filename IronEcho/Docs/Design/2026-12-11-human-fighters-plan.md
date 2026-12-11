# Human fighters implementation plan

**Goal:** MakeHuman boxers replace the IE-1 robots in the 1.12.0 web game, with an English UI.
**Spec:** `2026-12-11-human-fighters-design.md`. Executed natively in the approving session.

## Global constraints
- Exactly the 23 bones of `RIG_BONES` (`Tools/Build/Web/site/src/rig.js`), joints within 5 mm.
- Rules core, tracker and `anim.js` timing unchanged.
- No new downloads beyond the two approved files. No publish, no commit without a yes.

## Review focus
1. High guard / block: shoulders and elbows must not collapse or tear.
2. Deep duck and knockdown: hips and knees keep volume, shorts do not clip through legs.
3. Ladder rungs sharing a body stay distinguishable.
4. Weak laptop / no WebAssembly meshopt: plain GLB still loads.
5. Page load size does not grow past the robot build by more than about 5 MB.

## Tasks
1. **Exporter** `Tools/Build/Web/human/export_humans.py` -> `IE1_Forge.glb`, `IE1_Ember.glb` (names kept).
   Check: `check_humans.py` reports 23/23 bones, max joint error, triangles, file size.
2. **Loading** `rig.js` / `main.js`: use the GLB's materials; `setLivery(livery)` tints materials named `gear*`
   from `livery.gear` (added to each `ladder.js` rung). Drop the 8 robot textures.
3. **Rebuild** release page from the committed wasm (`Tools/Build/Web/human/rebuild_release.py`); no zig needed.
4. **English**: templates, `site/src/*.js` strings, website; robot wording becomes boxer wording.
5. **Verify** in the browser: menu, guard, jab, cross, block, duck, knockdown, portraits, console clean, 375 px.
