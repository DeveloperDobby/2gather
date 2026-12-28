"""Build the beta release from an explicit source inventory and verified clients."""
import argparse
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path, PurePosixPath
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

BASE = Path(__file__).resolve().parents[1]
DIST = BASE / "dist"
PACKAGES = BASE / "packages"
OUT = BASE / "out"
VERSION = (BASE / "VERSION").read_text(encoding="ascii").strip()
if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+-beta\.[0-9]+", VERSION):
    raise ValueError("Expected a beta release version in VERSION")


def regular(path):
    if not path.is_file() or path.resolve() != path or not path.is_relative_to(BASE):
        raise ValueError(f"Expected a regular project file: {path}")
    return path.read_bytes()


def output(path, data):
    if path.resolve() != path or not path.is_relative_to(BASE):
        raise ValueError(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


def archive(path, entries):
    if path.resolve() != path or not path.is_relative_to(BASE):
        raise ValueError(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with ZipFile(path, "w") as z:
        for name, src in sorted(entries.items()):
            if PurePosixPath(name).is_absolute() or ".." in name.split("/") or "\\" in name:
                raise ValueError(name)
            item = ZipInfo(name)
            item.create_system = 3
            item.external_attr = 0o100644 << 16
            z.writestr(item, regular(src), compress_type=ZIP_DEFLATED)
    with ZipFile(path) as z:
        if z.testzip() or any(z.read(k) != regular(v) for k, v in entries.items()):
            raise ValueError(f"Package verification failed: {path}")
    return path


def source_inventory():
    names = regular(BASE / "scripts/source-files.txt").decode("utf-8").splitlines()
    if not names or names != sorted(set(names)):
        raise ValueError("The source inventory must be sorted and unique")
    if (BASE / ".git").exists():
        tracked = subprocess.check_output(["git", "ls-files", "-z"], cwd=BASE)
        tracked_paths = set(tracked.decode("utf-8").split("\0")) - {""}
        # A web upload over 1.x leaves the original extension tree in Git.
        # It is never an input to the beta, even in a working tree with both versions.
        legacy = {path for path in tracked_paths if path.startswith("extension/")}
        if legacy:
            print(f"Excluding {len(legacy)} legacy extension/ files from the beta.", file=sys.stderr)
        expected = set(names)
        missing = expected - tracked_paths
        unexpected = tracked_paths - legacy - expected
        if missing or unexpected:
            raise ValueError("Review scripts/source-files.txt against tracked files. "
                             f"Missing: {sorted(missing)}. Unexpected: {sorted(unexpected)}")
    root_files = {".gitignore", ".gitattributes", "LICENSE", "LICENSE.md", "VERSION", "README.md", "CHANGELOG.md",
                  "ROADMAP.md", "SECURITY.md", "CONTRIBUTING.md", "THIRD_PARTY_NOTICES.md"}
    groups = {".github", "docs", "companion", "icons", "pwa", "relay", "scripts",
              "src", "tests", "vendor"}
    suffixes = {".js", ".mjs", ".py", ".md", ".html", ".css", ".png", ".svg", ".yml",
                ".webmanifest", ".service"}
    exceptions = {"scripts/source-files.txt", "pwa/requirements.txt", "relay/domains.json"}
    files = {}
    for name in names:
        path = PurePosixPath(name)
        if name not in root_files:
            allowed = (path.suffix in suffixes or name in exceptions or
                       (name.startswith("docs/benchmarks/") and path.suffix == ".json"))
            if (not allowed or path.parts[0] not in groups or ".." in path.parts or
                    path.as_posix() != name or "\\" in name):
                raise ValueError(f"File not allowed for packaging: {name}")
        regular(BASE / name)
        files[name] = BASE / name
    return files


def client_files(client):
    allowed = {"app.js", "manifest.json", "background.js",
               "icons/icon16.png", "icons/icon48.png", "icons/icon128.png"}
    if client == "connect":
        allowed.update({"options.js", "options.css", "options.html"})
    path = DIST / f"2gather-{client}-{VERSION}.zip"
    regular(path)
    with ZipFile(path) as z:
        if sorted(z.namelist()) != sorted(allowed) or z.testzip():
            raise ValueError(f"Unexpected contents in {path.name}")
        for name in allowed:
            if z.read(name) != regular(DIST / client / name):
                raise ValueError(f"Rebuild {client} before packaging")
        manifest = json.loads(z.read("manifest.json"))
        if client != "safari" and manifest["version_name"] != VERSION:
            raise ValueError(f"Version mismatch for {client}")
    return [path] + [DIST / client / name for name in sorted(allowed)]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--github", action="store_true", help="Also export source and manual upload ZIPs")
    args = parser.parse_args()
    sources = source_inventory()
    universal = {f"2gather/{name}": path for name, path in sources.items()}
    built = []
    for client in ("chromium", "connect", "safari"):
        zipped, *files = client_files(client)
        for file in [zipped, *files]:
            universal["2gather/" + file.relative_to(BASE).as_posix()] = file
        built.append(output(PACKAGES / zipped.name, regular(zipped)))
    script = DIST / "2gather.user.js"
    pilot = DIST / f"2gather-pilot-{VERSION}.html"
    if f"// @version      {VERSION}\n" not in regular(script).decode("utf-8"):
        raise ValueError("Version mismatch in userscript")
    universal[f"2gather/dist/{script.name}"] = script
    universal[f"2gather/dist/{pilot.name}"] = pilot
    built.append(output(PACKAGES / f"2gather-{VERSION}.user.js", regular(script)))
    built.append(output(PACKAGES / pilot.name, regular(pilot)))
    for folder, component in (("relay", "relay"), ("pwa", "rooms")):
        entries = {f"2gather-{component}/{k[len(folder)+1:]}": v for k, v in sources.items()
                   if k.startswith(folder + "/")}
        if component == "rooms":
            entries["2gather-rooms/README.md"] = sources["docs/PWA.md"]
        built.append(archive(PACKAGES / f"2gather-{component}-{VERSION}.zip", entries))
    built.append(archive(PACKAGES / f"2gather-universal-{VERSION}.zip", universal))
    built.append(output(PACKAGES / f"2gather-ROADMAP-{VERSION}.md", regular(sources["ROADMAP.md"])))
    checksums = "".join(f"{hashlib.sha256(regular(f)).hexdigest()}  {f.name}\n" for f in sorted(built))
    sums = output(PACKAGES / "SHA256SUMS.txt", checksums.encode("utf-8"))
    print(checksums, end="")
    if args.github:
        archive(OUT / f"2gather-github-v{VERSION}.zip",
                {f"2gather/{k}": v for k, v in sources.items()})
        assets = {"assets/" + p.name: p for p in [*built, sums]}
        assets["RELEASE_NOTES.md"] = sources[".github/RELEASE_NOTES.md"]
        archive(OUT / f"2gather-release-assets-v{VERSION}.zip", assets)


if __name__ == "__main__":
    main()
