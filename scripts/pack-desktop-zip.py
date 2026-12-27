import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

repo_root = Path(__file__).resolve().parent.parent
plugin_root = (repo_root / "plugins" / "stepvoice").resolve(strict=True)
manifest = json.loads((plugin_root / "step.plugin.json").read_text(encoding="utf-8"))
version = manifest["version"]
plugin_id = manifest["id"]

out_dir = repo_root / "dist-release"
out_dir.mkdir(parents=True, exist_ok=True)
output = out_dir / f"{plugin_id}-{version}.zip"
if output.exists():
    output.unlink()

files = [
    plugin_root / "step.plugin.json",
    plugin_root / "NOTICE.md",
    plugin_root / "LICENSE",
    plugin_root / "skills" / "stepvoice" / "SKILL.md",
    plugin_root / "server" / "stepvoice-mcp.cjs",
]

entries = [(path, path.relative_to(plugin_root).as_posix()) for path in files]
for path, name in entries:
    if path.resolve(strict=True) != path or not path.is_file() or "\\" in name:
        raise ValueError(f"Not a portable regular file: {name}")

with ZipFile(output, "x", compression=ZIP_DEFLATED, allowZip64=False) as archive:
    for path, name in entries:
        archive.write(path, arcname=name)

with ZipFile(output) as archive:
    stored = [entry.orig_filename for entry in archive.infolist()]
    if stored != [name for _, name in entries] or archive.testzip() is not None:
        raise ValueError("Archive entries or CRC do not match the expected package")
    total_compressed = sum(e.compress_size for e in archive.infolist())
    total_uncompressed = sum(e.file_size for e in archive.infolist())
    print(f"Verified portable Step Code Desktop ZIP: {output}")
    print(f"Entries ({len(stored)}): {stored}")
    print(f"Size: {total_compressed / 1024:.1f} KiB compressed / {total_uncompressed / 1024:.1f} KiB uncompressed")
