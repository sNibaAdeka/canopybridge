"""MakeHuman boxers for the web game: IE1_Forge.glb (the player's corner) and IE1_Ember.glb (the champion).

  BLENDER_USER_RESOURCES=<folder with MPFB 2.0.18 + makehuman_system_assets> \
  blender --background --python Tools/Build/Web/human/export_humans.py -- --out <dir>

The body, rig weights, skin, hair, eyes and shoes come from MPFB / MakeHuman (CC0 assets). The mesh is moved so its
joints sit on the game's skeleton (RIG_BONES in site/src/rig.js) and is bound to exactly those 23 bones, so the
procedural punches and the camera control drive it unchanged. Gloves and shorts are made here. The robot armour comes
from the IE-1 robots of 1.12.0 (release/play/assets at e3faf0f: IE1_<L>.glb and T_IE1_<L>_*.jpg), copied to IRONECHO_ROBOTS.
Blender space: metres, the fighter faces +X, its left is +Y, Z up.
"""
import argparse
import glob
import importlib
import math
import os
import re
import sys
from pathlib import Path

import bmesh
import bpy
import numpy as np
from mathutils import Matrix, Vector

HERE = Path(__file__).resolve().parent
RIG_JS = HERE.parent / "site" / "src" / "rig.js"

mpfb = "bl_ext.user_default.mpfb.services."
HumanService = importlib.import_module(mpfb + "humanservice").HumanService
TargetService = importlib.import_module(mpfb + "targetservice").TargetService
LocationService = importlib.import_module(mpfb + "locationservice").LocationService
DATA = Path(LocationService.get_user_data())

FIGHTERS = {
    "Forge": dict(race=dict(caucasian=1.0, asian=0.0, african=0.0), skin="young_caucasian_male", hair="short04",
                  muscle=0.85, weight=0.55, gear=(0.012, 0.07, 0.42), eye="brown"),
    "Ember": dict(race=dict(caucasian=0.0, asian=0.0, african=1.0), skin="young_african_male", hair="short01",
                  muscle=0.95, weight=0.65, gear=(0.42, 0.016, 0.012), eye="brown"),
}


def rig_bones():
    """name -> (head, tail, parent), read from rig.js so the two cannot drift apart."""
    src = RIG_JS.read_text(encoding="utf-8")
    block = src[src.index("export const RIG_BONES"):]
    block = block[:block.index("\n};")]
    pat = re.compile(r"^\s*(\w+): \[\[([^\]]+)\], \[([^\]]+)\], '(\w*)'\]", re.M)
    num = lambda s: np.array([float(x) for x in s.split(",")])
    return {m[1]: (num(m[2]), num(m[3]), m[4]) for m in pat.finditer(block)}


BONES = rig_bones()


def bone_for(group):
    """MPFB game_engine bone -> one of the game's bones (fingers into the hand, toes into the foot)."""
    if group in BONES:
        return group
    if group == "Root":
        return "root"
    m = re.match(r"(thumb|index|middle|ring|pinky)_\d+_([lr])$", group)
    if m:
        return f"hand_{m[2]}"
    m = re.match(r"ball_([lr])$", group)
    if m:
        return f"foot_{m[1]}"
    return None


class Part:
    """A piece of the fighter: vertices (n,3), faces, per-corner UVs, per-vertex {bone: weight}, one material."""

    def __init__(self, name, verts, faces, uvs, weights, material):
        self.name, self.verts, self.faces, self.uvs, self.weights, self.material = name, verts, faces, uvs, weights, material


def read_part(obj, material, keep=None):
    me = obj.data
    mw = obj.matrix_world
    if me.shape_keys:
        base = obj.shape_key_add(name="__mix", from_mix=True)
        co = [mw @ p.co for p in base.data]
        obj.shape_key_remove(base)
    else:
        co = [mw @ v.co for v in me.vertices]
    names = {g.index: g.name for g in obj.vertex_groups}
    uv = me.uv_layers.active.data if me.uv_layers.active else None
    verts, weights, remap = [], [], {}
    for v in me.vertices:
        if keep and not keep(v, names):
            continue
        w = {}
        for g in v.groups:
            b = bone_for(names[g.group])
            if b and g.weight > 1e-4:
                w[b] = w.get(b, 0.0) + g.weight
        remap[v.index] = len(verts)
        verts.append(co[v.index])
        weights.append(w)
    faces, uvs = [], []
    for p in me.polygons:
        if all(i in remap for i in p.vertices):
            faces.append([remap[i] for i in p.vertices])
            uvs.append([tuple(uv[li].uv) if uv else (0.0, 0.0) for li in p.loop_indices])
    for w in weights:
        if not w:
            w["head"] = 1.0  # eyes, brows and hair carry no body weights of their own
    # MakeHuman faces -Y with its left on +X; the game faces +X with its left on +Y: a quarter turn about Z.
    arr = np.array([(-v.y, v.x, v.z) for v in verts])
    return Part(obj.name, arr, faces, uvs, weights, material)


def rotation_between(a, b):
    a = Vector(a).normalized()
    b = Vector(b).normalized()
    return np.array(a.rotation_difference(b).to_matrix())


# Where the MakeHuman joints are put. The game's pivots (BONES) stay as they are; a person's neck sits well above the
# shoulders while the robot's did not, so the mesh keeps a person's shoulder and neck heights, a few cm off the pivots.
NECK_Z = 1.63
SHOULDER = (0.222, 1.525)  # (side, height)
# the game's arms are longer than a person's: thickened across the bone so they do not look like sticks
GIRTH = {"upperarm": 1.24, "lowerarm": 1.20, "thigh": 1.05, "calf": 1.04}
TORSO = ("root", "pelvis", "spine_01", "spine_02", "spine_03", "neck_01", "head", "clavicle_l", "clavicle_r")


def fit_segment(b):
    head, tail, _ = BONES[b]
    if b.startswith("upperarm"):
        side = 1.0 if b.endswith("_l") else -1.0
        head = np.array((0.0, side * SHOULDER[0], SHOULDER[1]))
    return head, tail


def torso_map(src):
    """Heights only: pelvis to neck stretched evenly onto the game's torso, the head carried on top unchanged."""
    z0, z1 = src["pelvis"][0][2], src["neck_01"][0][2]
    g0, g1 = BONES["pelvis"][0][2], NECK_Z

    def move(v):
        out = v.copy()
        z = v[:, 2]
        out[:, 2] = np.where(z <= z1, g0 + (z - z0) * (g1 - g0) / (z1 - z0), g1 + (z - z1))
        return out

    return move


def limb_matrices(src):
    out = {}
    for b in BONES:
        if b in TORSO:
            continue
        side = b[-1]
        key = f"lowerarm_{side}" if b.startswith(("fist_tip", "hand_")) else b
        sh, st = src[key]
        gh, gt = fit_segment(key)
        if key.startswith("foot"):
            out[b] = (np.eye(3), gh - sh)
            continue
        d_src, d_dst = st - sh, gt - gh
        r = rotation_between(d_src, d_dst)
        axis = d_src / np.linalg.norm(d_src)
        ratio = np.linalg.norm(d_dst) / np.linalg.norm(d_src)
        girth = GIRTH.get(key[:-2], 1.0)
        m = r @ (girth * np.eye(3) + (ratio - girth) * np.outer(axis, axis))
        out[b] = (m, gh - m @ sh)
    return out


def warp(part, src, scale):
    v = part.verts * scale
    torso = torso_map(src)(v)
    mats = limb_matrices(src)
    acc = np.zeros_like(v)
    total = np.zeros(len(v))
    for b in BONES:
        w = np.array([wd.get(b, 0.0) for wd in part.weights])
        if not w.any():
            continue
        moved = torso if b in TORSO else v @ mats[b][0].T + mats[b][1]
        acc += w[:, None] * moved
        total += w
    part.verts = np.where(total[:, None] > 0, acc / np.maximum(total, 1e-9)[:, None], v)


def vertex_normals(part):
    n = np.zeros_like(part.verts)
    for f in part.faces:
        p = part.verts[f]
        fn = np.zeros(3)
        for i in range(len(f)):
            fn += np.cross(p[i], p[(i + 1) % len(f)])
        for i in f:
            n[i] += fn
    return n / np.maximum(np.linalg.norm(n, axis=1), 1e-9)[:, None]


def subset(part, vert_mask, name=None, material=None):
    idx = np.flatnonzero(vert_mask)
    remap = {int(old): new for new, old in enumerate(idx)}
    faces, uvs = [], []
    for f, u in zip(part.faces, part.uvs):
        if all(i in remap for i in f):
            faces.append([remap[i] for i in f])
            uvs.append(u)
    return Part(name or part.name, part.verts[idx].copy(), faces, uvs, [dict(part.weights[i]) for i in idx],
                material or part.material)


def weight_of(part, *bones):
    return np.array([sum(w.get(b, 0.0) for b in bones) for w in part.weights])


def garment(body, bones, lo, hi, offset, flare, material, band, band_material, name):
    """Cloth made from the skin between two heights: pushed out along the normals, cut level at both ends, with a
    contrasting band at the top. Weights come with it, so it bends exactly like the body underneath."""
    near = (body.verts[:, 2] > lo - 0.12) & (body.verts[:, 2] < hi + 0.12) & (weight_of(body, *bones) > 0.7)
    normals = vertex_normals(body)
    t = np.clip((hi - body.verts[:, 2]) / (hi - lo), 0.0, 1.0)
    pushed = Part(name, body.verts + normals * (offset + flare * t * t)[:, None], body.faces, body.uvs, body.weights,
                  material)
    piece = subset(pushed, near)
    order = list(BONES)
    bm = bmesh.new()
    layer = bm.verts.layers.deform.verify()
    vs = []
    for co, w in zip(piece.verts, piece.weights):
        v = bm.verts.new(tuple(co))
        for b, x in w.items():
            v[layer][order.index(b)] = x
        vs.append(v)
    for f in piece.faces:
        bm.faces.new([vs[i] for i in f])

    def cut(z, keep_below=None):
        geom = list(bm.verts) + list(bm.edges) + list(bm.faces)
        bmesh.ops.bisect_plane(bm, geom=geom, plane_co=(0, 0, z), plane_no=(0, 0, 1),
                               clear_outer=keep_below is True, clear_inner=keep_below is False)

    cut(hi, True)
    cut(lo, False)
    cut(hi - band)
    bm.verts.index_update()
    parts = []
    for part_name, mat, upper in ((name, material, False), (name + "_band", band_material, True)):
        faces = [f for f in bm.faces if (f.calc_center_median().z > hi - band) == upper]
        used = sorted({v.index for f in faces for v in f.verts})
        remap = {old: new for new, old in enumerate(used)}
        bm.verts.ensure_lookup_table()
        verts = np.array([tuple(bm.verts[i].co) for i in used])
        weights = [{order[k]: x for k, x in bm.verts[i][layer].items()} for i in used]
        out_faces = [[remap[v.index] for v in f.verts] for f in faces]
        parts.append(Part(part_name, verts, out_faces, [[(0.0, 0.0)] * len(f) for f in out_faces], weights, mat))
    bm.free()
    parts[1].verts = parts[1].verts + vertex_normals(parts[1]) * 0.003
    return parts


def split_socks(shoes, boot, ankle=0.095):
    upper = [float(np.mean(shoes.verts[f, 2])) > ankle for f in shoes.faces]
    out = []
    for name, want, mat in (("shoes", False, shoes.material), ("socks", True, boot)):
        faces = [f for f, u in zip(shoes.faces, upper) if u == want]
        uvs = [uv for uv, u in zip(shoes.uvs, upper) if u == want]
        out.append(subset(Part(name, shoes.verts, faces, uvs, shoes.weights, mat), np.ones(len(shoes.verts), dtype=bool)))
    return out


def mesh_part(name, bm, material, weights_of):
    bm.verts.ensure_lookup_table()
    verts = np.array([tuple(v.co) for v in bm.verts])
    faces = [[v.index for v in f.verts] for f in bm.faces]
    bm.free()
    return Part(name, verts, faces, [[(0.0, 0.0)] * len(f) for f in faces], [weights_of(p) for p in verts], material)


def blob(center, axes, basis, segments=20):
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=segments, v_segments=segments // 2 + 2, radius=1.0)
    m = Matrix.Translation(Vector(center)) @ basis.to_4x4() @ Matrix.Diagonal((*axes, 1.0))
    bmesh.ops.transform(bm, matrix=m, verts=bm.verts)
    return bm


def voxel_union(blobs, voxel, name):
    me = bpy.data.meshes.new(name)
    joined = bmesh.new()
    for b in blobs:
        tmp = bpy.data.meshes.new("t")
        b.to_mesh(tmp)
        b.free()
        joined.from_mesh(tmp)
        bpy.data.meshes.remove(tmp)
    joined.to_mesh(me)
    joined.free()
    obj = bpy.data.objects.new(name, me)
    bpy.context.collection.objects.link(obj)
    mod = obj.modifiers.new("remesh", "REMESH")
    mod.mode, mod.voxel_size = "VOXEL", voxel
    smooth = obj.modifiers.new("smooth", "SMOOTH")
    smooth.factor, smooth.iterations = 0.6, 6
    dec = obj.modifiers.new("decimate", "DECIMATE")
    dec.ratio = 0.35
    dg = bpy.context.evaluated_depsgraph_get()
    out = bmesh.new()
    out.from_object(obj, dg)
    bmesh.ops.triangulate(out, faces=out.faces)
    bpy.data.objects.remove(obj)
    return out


def glove(side, gear, trim):
    """A boxing glove from the wrist toward the game's fist_tip (the strike point of the hit effects)."""
    wrist = BONES[f"hand_{side}"][0]
    tip = BONES[f"fist_tip_{side}"][0]
    down = Vector(tip - wrist).normalized()
    fwd = Vector((1.0, 0.0, 0.0))
    fwd = (fwd - down * fwd.dot(down)).normalized()
    out = down.cross(fwd).normalized()
    if (out.y > 0) != (side == "l"):
        out = -out
    basis = Matrix((fwd, out, down)).transposed()
    w = Vector(wrist)
    at = lambda f, o, d: w + fwd * f + out * o + down * d
    fist = voxel_union([
        blob(at(0.000, 0.004, 0.135), (0.078, 0.066, 0.105), basis),
        blob(at(0.014, 0.004, 0.180), (0.074, 0.068, 0.072), basis),
        blob(at(0.000, 0.002, 0.070), (0.060, 0.054, 0.075), basis),
        blob(at(0.062, -0.026, 0.100), (0.034, 0.032, 0.062), basis),
        blob(at(0.052, -0.022, 0.060), (0.034, 0.032, 0.050), basis),
    ], 0.008, f"glove_{side}")
    hand, fore = f"hand_{side}", f"lowerarm_{side}"
    main = mesh_part(f"glove_{side}", fist, gear, lambda p: {hand: 1.0})
    cuff_bm = bmesh.new()
    bmesh.ops.create_cone(cuff_bm, cap_ends=False, segments=24, radius1=0.050, radius2=0.052, depth=0.085)
    bmesh.ops.transform(cuff_bm, matrix=Matrix.Translation(at(0.0, 0.0, 0.012)) @ basis.to_4x4(), verts=cuff_bm.verts)
    bmesh.ops.triangulate(cuff_bm, faces=cuff_bm.faces)

    def cuff_weights(p):
        d = (Vector(p) - w).dot(down)
        t = min(1.0, max(0.0, (d + 0.02) / 0.06))
        return {hand: t, fore: 1.0 - t}

    cuff = mesh_part(f"cuff_{side}", cuff_bm, trim, cuff_weights)
    return [main, cuff]


def image_material(name, path, size, *, alpha=False, roughness=0.6, tmp=None):
    img = bpy.data.images.load(str(path))
    if max(img.size) > size:
        k = size / max(img.size)
        img.scale(int(img.size[0] * k), int(img.size[1] * k))
    fmt, ext = ("PNG", "png") if alpha else ("JPEG", "jpg")
    out = Path(tmp) / f"{name}.{ext}"
    img.file_format = fmt
    img.filepath_raw = str(out)
    img.save(quality=86)
    img = bpy.data.images.load(str(out))
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = nt.nodes["Principled BSDF"]
    tex = nt.nodes.new("ShaderNodeTexImage")
    tex.image = img
    nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
    bsdf.inputs["Roughness"].default_value = roughness
    if alpha:
        # glTF alphaMode MASK: alpha rounded against a cut-off
        cut = nt.nodes.new("ShaderNodeMath")
        cut.operation = "GREATER_THAN"
        cut.inputs[1].default_value = 0.35
        nt.links.new(tex.outputs["Alpha"], cut.inputs[0])
        nt.links.new(cut.outputs[0], bsdf.inputs["Alpha"])
    mat.use_backface_culling = not alpha
    return mat


def flat_material(name, rgb, roughness):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes["Principled BSDF"]
    bsdf.inputs["Base Color"].default_value = (*rgb, 1.0)
    bsdf.inputs["Roughness"].default_value = roughness
    return mat


def asset(kind, name, ext="mhclo"):
    hit = sorted(glob.glob(str(DATA / kind / name / f"*.{ext}")))
    if not hit:
        raise SystemExit(f"missing MakeHuman asset: {kind}/{name}")
    return hit[0]


def diffuse_of(mhmat):
    for line in Path(mhmat).read_text(encoding="utf-8", errors="replace").splitlines():
        if line.startswith("diffuseTexture"):
            return (Path(mhmat).parent / line.split(None, 1)[1].strip()).resolve()
    raise SystemExit(f"no diffuseTexture in {mhmat}")


# The IE-1 robots (the game's previous fighters, same skeleton) lend their armour: the person wears the robot's chest plate,
# shoulders, arms and shins. Rigidly bound to the same bones the robot used, so it moves exactly as the robot's parts did.
ROBOTS = Path(os.environ.get("IRONECHO_ROBOTS", str(HERE.parents[5] / "mh-tools" / "robots")))
ARMOR_BONES = ("spine_03", "clavicle_l", "clavicle_r", "upperarm_l", "upperarm_r", "lowerarm_l", "lowerarm_r",
               "calf_l", "calf_r", "foot_l", "foot_r")
COVERED = ("upperarm_l", "upperarm_r", "lowerarm_l", "lowerarm_r", "calf_l", "calf_r", "foot_l", "foot_r")


def scaled_copy(src, size, tmp):
    img = bpy.data.images.load(str(src))
    if max(img.size) > size:
        k = size / max(img.size)
        img.scale(int(img.size[0] * k), int(img.size[1] * k))
    out = Path(tmp) / Path(src).name
    img.file_format = "JPEG"
    img.filepath_raw = str(out)
    img.save(quality=88)
    return bpy.data.images.load(str(out))


def robot_material(livery, tmp):
    mat = bpy.data.materials.new(f"armor_{livery}")
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = nt.nodes["Principled BSDF"]

    def tex(kind, size, colour=True):
        node = nt.nodes.new("ShaderNodeTexImage")
        node.image = scaled_copy(ROBOTS / f"T_IE1_{livery}_{kind}.jpg", size, tmp)
        if not colour:
            node.image.colorspace_settings.name = "Non-Color"
        return node

    nt.links.new(tex("BaseColor", 2048).outputs["Color"], bsdf.inputs["Base Color"])
    orm = tex("ORM", 1024, False)
    split = nt.nodes.new("ShaderNodeSeparateColor")
    nt.links.new(orm.outputs["Color"], split.inputs["Color"])
    nt.links.new(split.outputs["Green"], bsdf.inputs["Roughness"])
    nt.links.new(split.outputs["Blue"], bsdf.inputs["Metallic"])
    nmap = nt.nodes.new("ShaderNodeNormalMap")
    nt.links.new(tex("Normal", 1024, False).outputs["Color"], nmap.inputs["Color"])
    nt.links.new(nmap.outputs["Normal"], bsdf.inputs["Normal"])
    nt.links.new(tex("Emissive", 512).outputs["Color"], bsdf.inputs["Emission Color"])
    bsdf.inputs["Emission Strength"].default_value = 1.0
    return mat


def robot_armor(livery, tmp):
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=str(ROBOTS / f"IE1_{livery}.glb"))
    new = [o for o in bpy.data.objects if o not in before]
    mesh = max((o for o in new if o.type == "MESH"), key=lambda o: len(o.data.vertices))
    names = {g.index: g.name for g in mesh.vertex_groups}
    uv = mesh.data.uv_layers.active.data
    mw = mesh.matrix_world
    verts, weights, remap = [], [], {}
    for v in mesh.data.vertices:
        if not v.groups:
            continue
        w = {names[g.group]: g.weight for g in v.groups if g.weight > 1e-4}
        if max(w, key=w.get) not in ARMOR_BONES:
            continue
        remap[v.index] = len(verts)
        verts.append(tuple(mw @ v.co))
        weights.append(w)
    faces, uvs = [], []
    for poly in mesh.data.polygons:
        if all(i in remap for i in poly.vertices):
            faces.append([remap[i] for i in poly.vertices])
            uvs.append([tuple(uv[li].uv) for li in poly.loop_indices])
    for o in new:
        bpy.data.objects.remove(o)
    return Part("armor", np.array(verts), faces, uvs, weights, robot_material(livery, tmp))


def build(livery, spec, tmp):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    macro = TargetService.get_default_macro_info_dict()
    macro.update(gender=1.0, age=0.5, muscle=spec["muscle"], weight=spec["weight"], height=0.62, proportions=0.9)
    macro["race"] = spec["race"]
    human = HumanService.create_human(macro_detail_dict=macro)
    rig = HumanService.add_builtin_rig(human, "game_engine")
    add = lambda path, kind: HumanService.add_mhclo_asset(path, human, asset_type=kind, subdiv_levels=0,
                                                          material_type="GAMEENGINE")
    extras = {
        "eyes": add(str(DATA / "eyes" / "low-poly" / "low-poly.mhclo"), "Eyes"),
        "brows": add(asset("eyebrows", "eyebrow001"), "Eyebrows"),
        "hair": add(asset("hair", spec["hair"]), "Hair"),
        "shoes": add(asset("clothes", "shoes04"), "Clothes"),
    }
    bpy.context.view_layer.update()

    skin = image_material(f"skin_{livery}", diffuse_of(asset("skins", spec["skin"], "mhmat")), 2048, roughness=0.52, tmp=tmp)
    gear = flat_material("gear", spec["gear"], 0.34)
    trim = flat_material("trim", (0.80, 0.78, 0.72), 0.5)
    mats = {
        "eyes": image_material(f"eyes_{livery}", DATA / "eyes" / "materials" / f"{spec['eye']}_eye.png", 512, roughness=0.2, tmp=tmp),
        "brows": image_material(f"brows_{livery}", diffuse_of(asset("eyebrows", "eyebrow001", "mhmat")), 512, alpha=True, tmp=tmp),
        "hair": image_material(f"hair_{livery}", diffuse_of(asset("hair", spec["hair"], "mhmat")), 512, alpha=True, tmp=tmp),
        "shoes": image_material(f"shoes_{livery}", diffuse_of(asset("clothes", "shoes04", "mhmat")), 1024, roughness=0.45, tmp=tmp),
    }

    def body_keep(v, names):
        groups = {names[g.group] for g in v.groups if g.weight > 0.5}
        return "body" in groups and not any(n.startswith("Delete.") for n in groups)

    body = read_part(human, skin, keep=body_keep)
    parts = [read_part(o, mats[k]) for k, o in extras.items()]

    heads = {}
    for b in rig.data.bones:
        name = bone_for(b.name) if b.name == "Root" else b.name
        h, t = rig.matrix_world @ b.head_local, rig.matrix_world @ b.tail_local
        heads[name] = (np.array((-h.y, h.x, h.z)), np.array((-t.y, t.x, t.z)))
    # one uniform scale so the person's shoulder-to-floor height is the one the fit asks for
    scale = float(SHOULDER[1] / heads["upperarm_l"][0][2])
    src = {k: (h * scale, t * scale) for k, (h, t) in heads.items()}
    for p in [body, *parts]:
        warp(p, src, scale)

    # the hands are inside the gloves
    body = subset(body, weight_of(body, "hand_l", "hand_r") < 0.5)
    legs = ("pelvis", "spine_01", "spine_02", "thigh_l", "thigh_r")
    waist, hem = 1.10, 0.60
    shorts = garment(body, legs, hem, waist, 0.014, 0.030, gear, 0.065, trim, "shorts")
    # skin well inside the shorts is removed so it cannot poke through when the legs bend
    z = body.verts[:, 2]
    hidden = (z < waist - 0.05) & (z > hem + 0.07) & (weight_of(body, *legs) > 0.7)
    # arms and shins are inside the robot armour: their skin goes, so nothing pokes through when the limbs bend
    hidden |= weight_of(body, *COVERED) > 0.5
    body = subset(body, ~hidden)
    parts = [p for p in parts if p.material != mats["shoes"]]  # the robot's feet instead of shoes
    parts = [body, *shorts, robot_armor(livery, tmp), *parts, *glove("l", gear, trim), *glove("r", gear, trim)]
    return parts


def make_scene(livery, parts):
    for o in list(bpy.data.objects):
        bpy.data.objects.remove(o)
    arm_data = bpy.data.armatures.new(f"{livery}_skeleton")
    arm = bpy.data.objects.new(f"{livery}_rig", arm_data)
    bpy.context.collection.objects.link(arm)
    bpy.context.view_layer.objects.active = arm
    bpy.ops.object.mode_set(mode="EDIT")
    eb = {}
    for name, (head, tail, parent) in BONES.items():
        b = arm_data.edit_bones.new(name)
        b.head, b.tail = Vector(head), Vector(tail)
        if parent:
            b.parent = eb[parent]
        eb[name] = b
    bpy.ops.object.mode_set(mode="OBJECT")

    materials = []
    verts, faces, uvs, midx, weights = [], [], [], [], []
    for p in parts:
        if p.material not in materials:
            materials.append(p.material)
        base = len(verts)
        verts.extend(p.verts.tolist())
        weights.extend(p.weights)
        for f, u in zip(p.faces, p.uvs):
            faces.append([base + i for i in f])
            uvs.extend(u)
            midx.append(materials.index(p.material))
    me = bpy.data.meshes.new(f"{livery}_mesh")
    me.from_pydata(verts, [], faces)
    for m in materials:
        me.materials.append(m)
    layer = me.uv_layers.new(name="UVMap")
    layer.data.foreach_set("uv", np.array(uvs, dtype=np.float32).ravel())
    me.polygons.foreach_set("material_index", np.array(midx, dtype=np.int32))
    me.polygons.foreach_set("use_smooth", np.ones(len(faces), dtype=bool))
    me.update()
    obj = bpy.data.objects.new(f"{livery}_body", me)
    bpy.context.collection.objects.link(obj)
    groups = {name: obj.vertex_groups.new(name=name) for name in BONES}
    for i, w in enumerate(weights):
        top = sorted(w.items(), key=lambda kv: -kv[1])[:4]
        total = sum(x for _, x in top) or 1.0
        for b, x in top:
            groups[b].add([i], x / total, "REPLACE")
    obj.parent = arm
    obj.modifiers.new("armature", "ARMATURE").object = arm
    return arm, obj


def preview(path):
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.samples = 16
    scene.render.resolution_x, scene.render.resolution_y = 700, 900
    world = bpy.data.worlds.new("w")
    scene.world = world
    world.use_nodes = True
    world.node_tree.nodes["Background"].inputs["Color"].default_value = (0.16, 0.17, 0.2, 1.0)
    world.node_tree.nodes["Background"].inputs["Strength"].default_value = 1.2
    sun = bpy.data.objects.new("sun", bpy.data.lights.new("sun", "SUN"))
    sun.data.energy = 3.0
    sun.rotation_euler = (math.radians(50), 0, math.radians(60))
    scene.collection.objects.link(sun)
    cam = bpy.data.objects.new("cam", bpy.data.cameras.new("cam"))
    cam.data.lens = 70
    scene.collection.objects.link(cam)
    scene.camera = cam
    eye, target = Vector((4.1, 2.0, 1.25)), Vector((0.0, 0.0, 0.98))
    cam.location = eye
    cam.rotation_euler = (target - eye).to_track_quat("-Z", "Y").to_euler()
    scene.render.filepath = str(path)
    bpy.ops.render.render(write_still=True)


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--preview", help="folder for preview renders")
    ap.add_argument("--livery", default="Forge,Ember")
    args = ap.parse_args(argv)
    out = Path(args.out)
    tmp = out / "tex"
    tmp.mkdir(parents=True, exist_ok=True)
    for livery in args.livery.split(","):
        parts = build(livery, FIGHTERS[livery], tmp)
        _arm, obj = make_scene(livery, parts)
        path = out / f"IE1_{livery}.glb"
        bpy.ops.export_scene.gltf(filepath=str(path), export_format="GLB", export_animations=False,
                                  export_yup=True, export_apply=False, export_image_format="AUTO")
        tris = sum(len(p.vertices) - 2 for p in obj.data.polygons)
        print(f"HUMAN {livery}: {tris} triangles, {len(obj.data.vertices)} vertices, {path.stat().st_size // 1024} KB")
        if args.preview:
            preview(Path(args.preview) / f"{livery}.png")


main()
