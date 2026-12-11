"""Checks the exported boxers against the game's skeleton: python3 check_humans.py <folder with IE1_*.glb>"""
import json
import re
import struct
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent


def bones():
    src = (HERE.parent / "site" / "src" / "rig.js").read_text(encoding="utf-8")
    block = src[src.index("export const RIG_BONES"):]
    block = block[:block.index("\n};")]
    pat = re.compile(r"^\s*(\w+): \[\[([^\]]+)\], \[[^\]]+\], '\w*'\]", re.M)
    return {m[1]: np.array([float(x) for x in m[2].split(",")]) for m in pat.finditer(block)}


def local_matrix(node):
    if "matrix" in node:
        return np.array(node["matrix"]).reshape(4, 4).T
    x, y, z, w = node.get("rotation", [0, 0, 0, 1])
    r = np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                  [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                  [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]])
    m = np.eye(4)
    m[:3, :3] = r @ np.diag(node.get("scale", [1, 1, 1]))
    m[:3, 3] = node.get("translation", [0, 0, 0])
    return m


def main(folder):
    want = bones()
    failed = False
    for name in ("IE1_Forge.glb", "IE1_Ember.glb"):
        path = Path(folder) / name
        data = path.read_bytes()
        doc = json.loads(data[20:20 + struct.unpack("<I", data[12:16])[0]])
        nodes = doc["nodes"]
        parent = {c: i for i, n in enumerate(nodes) for c in n.get("children", [])}

        def world(i):
            m = local_matrix(nodes[i])
            return world(parent[i]) @ m if i in parent else m

        joints = {nodes[i]["name"]: world(i)[:3, 3] for i in doc["skins"][0]["joints"]}
        missing = sorted(set(want) - set(joints))
        extra = sorted(set(joints) - set(want))
        # glTF is Y up: Blender (x, y, z) is stored as (x, z, -y)
        err = max(np.linalg.norm(joints[b] - np.array((v[0], v[2], -v[1]))) for b, v in want.items() if b in joints)
        tris = sum(doc["accessors"][p["indices"]]["count"] // 3 for m in doc["meshes"] for p in m["primitives"])
        mats = [m["name"] for m in doc.get("materials", [])]
        ok = not missing and not extra and err < 0.005 and "gear" in mats
        failed = failed or not ok
        print(f"{'OK  ' if ok else 'FAIL'} {name}: {len(joints)}/{len(want)} bones, max joint error {err * 1000:.2f} mm, "
              f"{tris} triangles, {len(data) // 1024} KB, materials {mats}")
        if missing or extra:
            print(f"     missing {missing} extra {extra}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
