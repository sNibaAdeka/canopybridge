"""Rebuild the game page of the committed website (release/) after a change to the page, its scripts or the fighters.

  python3 Tools/Build/Web/human/rebuild_release.py --humans <folder with IE1_*.glb> [--out <folder>] [--base <rev>]

The compiled rules core, the libraries, the fonts and the pose model are taken from the committed release, so no zig,
binaryen or npm is needed. Whatever filled each placeholder of the page template at <base> is read back from that
release's page and reused. Needs Pillow (site_build imports it for the icon).
"""
import argparse
import base64
import re
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
WEB = HERE.parent
sys.path.insert(0, str(WEB))
import site_build as sb  # noqa: E402


def git_show(rev, path):
    top = Path(subprocess.check_output(["git", "-C", str(WEB), "rev-parse", "--show-toplevel"], text=True).strip())
    rel = path.relative_to(top).as_posix()
    return subprocess.check_output(["git", "-C", str(top), "show", f"{rev}:{rel}"]).decode("utf-8")


def placeholders_of(template, page):
    """{name: text} that turns `template` into a page that contains it."""
    parts = re.split(r"@@([A-Z0-9_]+)@@", template)
    pos = page.index(parts[0])
    values = {}
    for name, literal in zip(parts[1::2], parts[2::2]):
        start = pos + len(parts[0]) if not values else pos
        end = page.index(literal, start) if literal else len(page)
        values[name] = page[start:end]
        pos = end + len(literal)
    return values


def rebuild_landing(out, media_src, base):
    """The website's front page and privacy page from public/*.html, with new portraits, hero picture and gameplay clip."""
    import public_build as pb

    for i in range(1, 7):  # the committed sources of the portraits (portraits.js writes the same place)
        shutil.copy2(media_src / "foes" / f"{i}.jpg", WEB / "public" / "foes" / f"{i}.jpg")
    media = out / "media"
    shutil.copy2(media_src / "hero.jpg", media / "hero.jpg")
    video = pb.gameplay_video(media_src / "frames", media)
    if not video:
        raise SystemExit("no gameplay clip: ffmpeg and frames are needed")
    old = placeholders_of(git_show(base, WEB / "public" / "index.html"), git_show(base, WEB / "release" / "index.html"))
    page = (WEB / "public" / "index.html").read_text(encoding="utf-8")
    page = (page.replace("@@VIDEO@@", video).replace("@@ZIP_MB@@", old["ZIP_MB"]).replace("@@VERSION@@", sb.GAME_VERSION)
            .replace("@@FOES@@", pb.foe_cards(WEB, media)))
    if "@@" in page:
        raise SystemExit("public/index.html: unfilled placeholder")
    (out / "index.html").write_text(page, encoding="utf-8")
    privacy = (WEB / "public" / "privacy.html").read_text(encoding="utf-8").replace("@@VERSION@@", sb.GAME_VERSION)
    (out / "privacy" / "index.html").write_text(privacy, encoding="utf-8")
    print(f"[rebuild] landing page, {len(list((media / 'foes').glob('*.jpg')))} portraits, clip {(media / 'gameplay.mp4').stat().st_size // 1024} KB")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--humans", "--fighters", dest="humans", required=True, help="folder with the IE1_* models (and T_IE1_* textures)")
    ap.add_argument("--out", default=str(WEB / "release"))
    ap.add_argument("--base", default="HEAD")
    ap.add_argument("--media", help="folder with hero.jpg, foes/1..6.jpg and frames/f000.jpg..: rebuilds the landing page too")
    args = ap.parse_args()

    template_path = WEB / "site" / "index.template.html"
    old_page = git_show(args.base, WEB / "release" / "play" / "index.html")
    values = placeholders_of(git_show(args.base, template_path), old_page)
    values["VERSION"] = sb.GAME_VERSION
    values["GAME_JS"] = sb.bundle(WEB / "site" / "src", sb.GAME_BUNDLE)
    values["CAMERA_MENU"] = sb.CAMERA_MENU
    href = re.search(r'href="([^"]+)"', values.get("DOWNLOAD_MENU", ""))
    if href:  # the same button site_build.build_standalone writes, with the link the release already uses
        values["DOWNLOAD_MENU"] = (f'<a class="ghost dl-win" href="{href[1]}" download>DOWNLOAD FOR WINDOWS<small>IronEcho.exe, '
                                   'offline</small></a>')
    page = template_path.read_text(encoding="utf-8")
    for name, text in values.items():
        page = page.replace(f"@@{name}@@", text)
    left = re.findall(r"@@[A-Z0-9_]+@@", page.replace(values["GAME_JS"], ""))
    if left:
        raise SystemExit(f"unfilled placeholders: {left}")
    lang = re.search(r'<html lang="([a-z]+)"', template_path.read_text(encoding="utf-8"))
    document = sb.full_document(page).replace('<html lang="ru">', f'<html lang="{lang[1] if lang else "en"}">', 1)

    out = Path(args.out)
    if out.resolve() != (WEB / "release").resolve():
        shutil.copytree(WEB / "release", out, dirs_exist_ok=True)
    (out / "play" / "index.html").write_text(document, encoding="utf-8")
    assets = out / "play" / "assets"
    for old in list(assets.glob("IE1_*")) + list(assets.glob("T_IE1_*")):
        old.unlink()
    # 1.14: the robots again: every IE1_* model (plain and meshopt) and T_IE1_* texture in the folder given
    src = Path(args.humans)
    for f in sorted(list(src.glob("IE1_*")) + list(src.glob("T_IE1_*"))):
        shutil.copy2(f, assets / f.name)
    # the rating server replays bouts with the page's own modules
    for name in ("core.js", "replay.js", "ratingrules.js", "rating.js", "telemetry.js"):
        shutil.copy2(WEB / "site" / "src" / name, out / "lib" / name)
    phone = (WEB / "site" / "phone.template.html").read_text(encoding="utf-8")
    (out / "phone" / "index.html").write_text(phone.replace("@@PEERJS@@", "../play/vendor/peerjs/peerjs.min.js"), encoding="utf-8")
    if args.media:
        rebuild_landing(out, Path(args.media), args.base)
    core = re.search(r'CORE_WASM_B64 = "([^"]+)"', (out / "api" / "core_build.mjs").read_text(encoding="utf-8"))[1]
    base64.b64decode(core)
    if core not in document:
        raise SystemExit("the page does not carry the rating server's rules core")
    size = sum(p.stat().st_size for p in assets.iterdir())
    print(f"[rebuild] {out}: page {len(document.encode()) // 1024} KB, play/assets {size // 1024} KB, version {sb.GAME_VERSION}")


if __name__ == "__main__":
    main()
