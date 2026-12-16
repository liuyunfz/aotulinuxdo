"""Build offline, unsigned Chrome/Edge and Firefox packages from one source tree."""
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'dist'


def package(firefox):
    manifest = json.loads((ROOT / 'manifest.json').read_text(encoding='utf-8'))
    files = ['README.md', 'README_EN.md', 'linux.do.png', 'background/service-worker.js']
    for directory in ('options', 'content', 'lib'):
        files += [p.relative_to(ROOT).as_posix() for p in sorted((ROOT / directory).iterdir())
                  if p.suffix in ('.css', '.js', '.html', '.LICENSE')]
    if firefox:
        files.append('background/gecko-proxy.js')
        manifest.pop('minimum_chrome_version')
        # Firefox requires explicit host access for every proxy.onRequest filter.
        manifest['host_permissions'] = [
            'https://*.linux.do/*', 'https://*.ldstatic.com/*', 'https://idcflare.com/*'
        ]
        manifest['background'] = {'scripts': [
            'options/subscription.js', 'options/sites.js', 'options/gecko.js',
            'background/gecko-proxy.js', 'background/service-worker.js'
        ]}
        manifest['options_ui'] = {'page': manifest.pop('options_page'), 'open_in_tab': True}
        manifest['browser_specific_settings'] = {'gecko': {
            'id': 'aotulinuxdo@liuyunfz.github.io', 'strict_min_version': '140.0'
        }}
    else:
        files.append('background/proxy-migration.js')
    platform = 'firefox' if firefox else 'chromium'
    path = OUT / f"aotulinuxdo-{manifest['version']}-{platform}.zip"
    with ZipFile(path, 'w', compression=ZIP_DEFLATED) as archive:
        archive.writestr('manifest.json', json.dumps(manifest, ensure_ascii=False, indent=2) + '\n')
        for item in files:
            archive.write(ROOT / item, item)
    print(path)


if __name__ == '__main__':
    OUT.mkdir(exist_ok=True)
    package(False)
    package(True)
