"""Build all clients without modifying the network configuration or downloading code."""
from pathlib import Path
import json
import re
import shutil
import zipfile

root = Path(__file__).resolve().parents[1]
dist = root / 'dist'
dist.mkdir(exist_ok=True)
version = (root / 'VERSION').read_text(encoding='ascii').strip()
if not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+-beta\.[0-9]+', version):
    raise ValueError('Expected a beta release version in VERSION')

def source(*names):
    return '\n'.join((root / 'src' / f'{name}.js').read_text(encoding='utf-8') for name in names)

lib = (root / 'vendor' / 'mqtt.min.js').read_text(encoding='utf-8')
shared = source('protocol', 'watch')
markup = (root / 'src' / 'panel.html').read_text(encoding='utf-8')
core = 'const PANEL_MARKUP = ' + json.dumps(markup, ensure_ascii=False) + ';\n' + source('features', 'managed', 'sync', 'player', 'room', 'ui', 'main')
def bundle(ua, connect=False):
    return '(()=>{\n' + lib + '\nconst USERSCRIPT = ' + json.dumps(ua) + ';\nconst CONNECT_BUILD = ' + json.dumps(connect) + ';\n' + shared + '\n' + (source('route-client') if connect else '') + '\n' + core + '\n})();\n'

meta = f"""// ==UserScript==
// @name         2gather Universal (3.0 beta)
// @namespace    2gather-universal
// @version      {version}
// @description  Sync playback and open the host's Netflix title once when joining.
// @match        https://*/*
// @match        http://localhost/*
// @match        http://127.0.0.1/*
// @run-at       document-idle
// @noframes
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_getTab
// @grant        GM_saveTab
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM.registerMenuCommand
// @grant        GM.getTab
// @grant        GM.saveTab
// @sandbox      DOM
// ==/UserScript==
"""
(dist / '2gather.user.js').write_text(meta + bundle(True), encoding='utf-8', newline='\n')
background = '(()=>{\n' + shared + '\n' + source('background') + '\n})();\n'
matches = ['https://*/*', 'http://localhost/*', 'http://127.0.0.1/*']
icons = {str(n): f'icons/icon{n}.png' for n in (16, 48, 128)}
for platform in ('chromium', 'safari', 'connect'):
    folder = dist / platform
    folder.mkdir(exist_ok=True)
    chromium = platform != 'safari'
    connect = platform == 'connect'
    manifest = {
        'manifest_version': 3, 'name': '2gather Universal (Beta)',
        'version': '3.0.0.100' if chromium else '3.0.100',
        'description': "Sync HTML5 videos and open the host's Netflix title when joining a room.",
        'permissions': ['storage'], 'host_permissions': matches,
        'action': {'default_title': '2gather'},
        'background': {'service_worker': 'background.js'} if chromium else
                      {'scripts': ['background.js'], 'persistent': False},
        'content_scripts': [{'matches': matches, 'js': ['app.js'], 'run_at': 'document_idle', 'all_frames': False}],
        'icons': icons,
    }
    if chromium:
        manifest['version_name'] = version
        manifest['minimum_chrome_version'] = '102'
    extras = []
    bg = background
    if connect:
        domains = json.loads((root / 'relay/domains.json').read_text())
        manifest.update({
            'name':'2gather Connect (Beta)',
            'description':'Sync Netflix playback through an optional, locally approved 2gather HTTPS relay.',
            'minimum_chrome_version':'120',
            'options_page':'options.html', 'incognito':'not_allowed',
            'permissions':['storage','alarms','proxy','webRequest','webRequestAuthProvider'],
            'host_permissions':['https://*.' + domain + '/*' for domain in domains],
            'optional_host_permissions':['https://*/*'],
        })
        manifest['content_scripts'][0]['matches'] = ['https://www.netflix.com/*','https://netflix.com/*']
        extras = ['options.html','options.css','options.js']
        for name in extras:
            shutil.copyfile(root / 'src' / name, folder / name)
        bg += '(() => {\nconst VIDEO_DOMAINS = ' + json.dumps(domains) + ';\n' + shared + '\n' + source('route') + '\ninstallConnect(chrome);\n})();\n'
    (folder / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8', newline='\n')
    (folder / 'app.js').write_text(bundle(False, connect), encoding='utf-8', newline='\n')
    (folder / 'background.js').write_text(bg, encoding='utf-8', newline='\n')
    shutil.copytree(root / 'icons', folder / 'icons', dirs_exist_ok=True)
    with zipfile.ZipFile(dist / f'2gather-{platform}-{version}.zip', 'w') as package:
        for name in sorted(['manifest.json', 'app.js', 'background.js', *icons.values(), *extras]):
            entry = zipfile.ZipInfo(name)
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            package.writestr(entry, (folder / name).read_bytes(), compress_type=zipfile.ZIP_DEFLATED)

# Standalone report viewer. All calculations run in the local document.
pilot=(root/'src/pilot.html').read_text(encoding='utf-8')
js=source('pilot')
assert '</script' not in js.lower()
(dist/f'2gather-pilot-{version}.html').write_text(pilot.replace('/* PILOT_SCRIPT */',js),encoding='utf-8', newline='\n')
