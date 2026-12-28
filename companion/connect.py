#!/usr/bin/env python3
"""Opt-in Tailscale integration; never invoked by a room or web page."""
import argparse, json, shutil, subprocess, sys

def command(args):
    exe=shutil.which('tailscale')
    if not exe: raise RuntimeError('Install and sign in to Tailscale first: https://tailscale.com/download')
    return subprocess.run([exe,*args],check=True,text=True,capture_output=True,timeout=30).stdout

def main():
    p=argparse.ArgumentParser(description='2gather Connect — user-controlled network routing')
    sub=p.add_subparsers(dest='action',required=True)
    sub.add_parser('status'); sub.add_parser('advertise'); sub.add_parser('stop-advertise'); sub.add_parser('disconnect')
    c=sub.add_parser('connect');c.add_argument('node',help='Approved exit node identifier from your own tailnet')
    a=p.parse_args()
    if a.action=='status':
        s=json.loads(command(['status','--json']));print(json.dumps({'backend':s.get('BackendState'),'exitNode':s.get('ExitNodeStatus')},indent=2));return
    opts={'advertise':['--advertise-exit-node=true'],'stop-advertise':['--advertise-exit-node=false'],'disconnect':['--exit-node=']}
    if a.action=='connect':
        if not a.node or len(a.node)>253 or any(x.isspace() for x in a.node):raise ValueError('Invalid node identifier')
        opts['connect']=['--exit-node='+a.node]
    print('This changes your device routing or shares your internet connection. Use only with consent and trusted devices; Netflix access is not guaranteed.')
    if input('Type YES to continue: ')!='YES':return
    print(command(['set',*opts[a.action]]))
if __name__=='__main__':
    try:main()
    except (RuntimeError,ValueError,subprocess.SubprocessError) as e:sys.exit(str(e))
