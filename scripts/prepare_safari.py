"""Validate the extension and create Swift Xcode targets with Apple's packager on a Mac."""
from pathlib import Path
import sys
import json
import argparse
import subprocess
import re
import shlex

parser=argparse.ArgumentParser()
parser.add_argument('--bundle-id',required=True)
parser.add_argument('--platform',choices=['ios','macos','both'],default='both')
parser.add_argument('--out',type=Path,default=Path('Apple'))
parser.add_argument('--check',action='store_true')
args=parser.parse_args()
if not re.fullmatch(r'[a-zA-Z][\w-]*(?:\.[a-zA-Z][a-zA-Z0-9-]*){2,}',args.bundle_id):
    parser.error('Use a reverse-DNS bundle identifier you own')
root=Path(__file__).resolve().parents[1]
source=root/'dist'/'safari'
manifest=json.loads((source/'manifest.json').read_text())
assert manifest['permissions']==['storage']
for filename in ['app.js','background.js',*manifest['icons'].values()]:
    if not (source/filename).is_file():parser.error('Build the Safari extension first')
cmd=['xcrun','safari-web-extension-packager',str(source),'--project-location',str(args.out.resolve()),
     '--app-name','TwoGather','--bundle-identifier',args.bundle_id,'--copy-resources','--swift','--no-open']
if args.platform!='both':cmd+=['--'+args.platform+'-only']
if args.check:print(shlex.join(cmd))
elif sys.platform!='darwin':parser.error('Xcode on macOS is required')
else:subprocess.run(cmd,check=True)
