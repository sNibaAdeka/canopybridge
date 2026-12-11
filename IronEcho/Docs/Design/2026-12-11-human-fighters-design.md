# Human fighters for IRON ECHO (approved in chat, 2026-12-11)

## Intent
Replace the robot fighters with realistic MakeHuman people. Build on 1.12.0, ship the UI in English.

## Goals
- Two human boxers (blue corner / red corner) with skin, hair, boxing gloves, shorts, shoes.
- Every punch, block, slip, duck, knockdown and camera control behaves as before.
- Six ladder opponents stay visually distinct.

## Non-goals
- No change to the combat rules core (C++/WebAssembly) or the tracker.
- No pre-made animation clips.
- No publishing without a separate yes.

## Approaches
- A (chosen): fit the MakeHuman body to the game's 23-bone skeleton. Camera punches keep driving the fighter.
- B: use MakeHuman/Mixamo rig with canned animation clips. Rejected: the player's punches would stop driving the fighter.
- Quaternius ready characters. Rejected by the owner in favour of MakeHuman.

## How
- `Tools/Blender/Human/export_humans.py`, run with MPFB 2.0.18 in an isolated Blender user folder, CC0 system assets only.
- MPFB `game_engine` rig -> posed so joints land on `RIG_BONES` (site/src/rig.js) -> mesh baked -> rebound to
  exactly those 23 bones with smooth weights. Axes: +X forward, +Y left, Z up.
- GLB carries its own materials and embedded textures. Material named `gear*` is tinted per ladder opponent.
- Output keeps the file names `IE1_Forge.glb` / `IE1_Ember.glb`.

## Change during the work: robot armour (owner, 2026-12-11)
The owner asked for the robots to be laid over the people. The IE-1 robots share the skeleton, so the exporter takes their chest
rig, shoulders, arms, forearms and shins (`ARMOR_BONES`), rigidly bound as before, and removes the human skin under the limb
armour. Shoes give way to the robot feet. The armour keeps the robots' textures and per-opponent repaint (hue, shell, glow);
gloves and shorts take the `gear` colour. The armour lights flare when the bot loads a punch, as the visor did.

## Checks
- All 23 bones present, joint positions within 5 mm of `RIG_BONES`.
- Existing repo checks that run without new downloads.
- In the browser: guard, jab, cross, block, duck, knockdown, ladder portraits, menu.
