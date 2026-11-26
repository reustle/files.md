#!/usr/bin/env python3
"""Export web/ to docs/ without modifying hand-written Markdown documentation."""

import argparse
import hashlib
import json
import subprocess
from pathlib import Path, PurePosixPath


ROOT = Path(__file__).resolve().parent.parent
MANIFEST = '.files-md-build.json'
BROWSER_CONFIG = b'''// Generated browser-folder-only build. No notes server is contacted.
window.FILES_MD_BROWSER_ONLY = true;
window.FILES_MD_LOCAL_SERVER = false;
'''


def build_files():
    files = {
        path.relative_to(ROOT / 'web').as_posix(): path.read_bytes()
        for path in sorted((ROOT / 'web').rglob('*'))
        if path.is_file() and path.suffix.lower() != '.md'
        and not any(part.startswith('.') for part in path.relative_to(ROOT / 'web').parts)
    }
    files['server-config.js'] = BROWSER_CONFIG
    digest = hashlib.sha256(Path(__file__).read_bytes())
    for name, content in sorted(files.items()):
        digest.update(name.encode() + b'\0' + content + b'\0')
    version = digest.hexdigest()[:16]
    html = files['index.html'].decode().replace('?v=', '?v=' + version)
    html = html.replace('    <link rel="canonical" href="https://app.files.md/">\n', '')
    files['index.html'] = html.encode()
    files['.nojekyll'] = b''
    files[MANIFEST] = (json.dumps({'version': version, 'files': sorted(files)}, indent=2) + '\n').encode()
    return files


def previous_files(output):
    manifest = output / MANIFEST
    if not manifest.exists():
        return set()
    names = set(json.loads(manifest.read_text())['files'])
    for name in names:
        path = PurePosixPath(name)
        if path.is_absolute() or '..' in path.parts or path.suffix.lower() == '.md':
            raise ValueError('Invalid generated asset path: ' + name)
    return names


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='Fail if the committed export is stale')
    parser.add_argument('--output', type=Path, default=ROOT / 'docs')
    parser.add_argument('--stage', action='store_true', help='Stage generated docs assets for commit')
    args = parser.parse_args()
    if args.stage and (args.output != ROOT / 'docs' or args.check):
        parser.error('--stage requires the default output and cannot be combined with --check')
    generated = build_files()
    previous = previous_files(args.output)
    changed = [name for name, content in generated.items()
               if not (args.output / name).is_file() or (args.output / name).read_bytes() != content]
    stale = previous - generated.keys()
    if args.check:
        if changed or stale:
            raise SystemExit('Static export is stale; run make pages.\n' + '\n'.join(sorted(set(changed) | stale)))
        print('Static export is up to date.')
        return
    # Refuse to replace an unrelated document or asset on first export.
    for name in changed:
        if (args.output / name).exists() and name not in previous and name != MANIFEST:
            raise SystemExit('Refusing to replace an unmanaged file: ' + str(args.output / name))
    for name in changed:
        path = args.output / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(generated[name])
    for name in stale:
        (args.output / name).unlink(missing_ok=True)
    if args.stage:
        # Include obsolete tracked assets even if make pages already removed them.
        indexed = subprocess.run(['git', 'show', ':docs/' + MANIFEST], cwd=ROOT,
                                 capture_output=True)
        managed = set(generated)
        if indexed.returncode == 0:
            managed.update(json.loads(indexed.stdout)['files'])
        tracked = set(subprocess.check_output(['git', 'ls-files', '-z', '--', 'docs/'],
                                              cwd=ROOT).decode().split('\0'))
        paths = ['docs/' + name for name in sorted(managed)
                 if name in generated or 'docs/' + name in tracked]
        subprocess.run(['git', '--literal-pathspecs', 'add', '-A', '--', *paths], cwd=ROOT, check=True)
    print(f'Exported {len(generated)} static files to {args.output}; Markdown documentation preserved.')


if __name__ == '__main__':
    main()
