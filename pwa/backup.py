"""Export an online snapshot or restore into a NEW file. Invalidate all sessions."""
import argparse
import contextlib
import os
from pathlib import Path
import sqlite3
import tempfile


def snapshot(database,destination):
    src=Path(database).resolve(strict=True)
    dest=Path(destination)
    if dest.exists() or dest.is_symlink():
        raise FileExistsError('Choose a new, unused destination')
    # Publish a complete snapshot only. Never overwrite an existing database.
    with tempfile.TemporaryDirectory(dir=dest.parent) as work:
        tmp=Path(work)/'snapshot'
        tmp.touch(mode=0o600)
        with contextlib.closing(sqlite3.connect(src.as_uri()+'?mode=ro',uri=True)) as old, \
             contextlib.closing(sqlite3.connect(tmp)) as new:
            old.backup(new,pages=128)
            new.execute('PRAGMA journal_mode=DELETE')
            new.execute('PRAGMA secure_delete=ON')
            names={n for n, in new.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            if not {'users','rooms','members','friends','sessions','passes'}<=names:
                raise ValueError('Not a 2gather Rooms database')
            with new:
                new.execute('DELETE FROM sessions')
                new.execute('DELETE FROM passes')
                if 'controller_lease' in names:new.execute('DELETE FROM controller_lease')
                if 'recovery' in names:new.execute('DELETE FROM recovery')
            new.execute('VACUUM')
            if new.execute('PRAGMA integrity_check').fetchall()!=[('ok',)]:
                raise ValueError('Snapshot integrity check failed')
        os.link(tmp,dest)


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source')
    parser.add_argument('destination')
    args=parser.parse_args()
    try: snapshot(args.source,args.destination)
    except (OSError,ValueError,sqlite3.Error) as exc:parser.error(str(exc))
    print('Snapshot ready. Members must sign in again after restoration.')
