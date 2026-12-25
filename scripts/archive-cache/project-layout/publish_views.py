import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import hashlib
import json
import shlex
import subprocess
import sys

STATE=Path(os.environ["ARCHIVE_LAYOUT_STATE"]).resolve()
ARCHIVE=STATE/'plan.json.gz'
REV=hashlib.sha256(ARCHIVE.read_bytes()).hexdigest()[:18]
IMPLEMENTATION=(STATE/'view_remote.py').read_text()
HOST={'primary':'cluster-a','backup':'cluster-c'}

def call(role,action):
    code=shlex.join(['nice','-n','15','python3','-c',IMPLEMENTATION,role,action,REV])
    with ARCHIVE.open('rb') as payload:
        r=subprocess.run(['ssh','-o','BatchMode=yes','-o','ConnectTimeout=8',
                          HOST[role],code],stdin=payload if action=='prepare' else subprocess.DEVNULL,
                         capture_output=True,text=True,timeout=900)
    if r.returncode:
        raise RuntimeError(f'{role} {action}: {r.stderr[-2600:] or r.stdout[-2600:]}')
    value=json.loads(r.stdout)
    print(role,action,value,flush=True)
    return value

if __name__=='__main__':
    action=sys.argv[1] if len(sys.argv)>1 else 'all'
    roles=tuple(HOST)
    if action in ('all','prepare'):
        with ThreadPoolExecutor(max_workers=2) as pool:
            prepared=dict(zip(roles,pool.map(lambda role:call(role,'prepare'),roles)))
        assert {v['revision'] for v in prepared.values()}=={REV}
        assert len({v['snapshot'] for v in prepared.values()})==1
    if action in ('all','promote'):
        for role in reversed(roles):
            call(role,'promote')
    if action in ('all','promote','verify'):
        with ThreadPoolExecutor(max_workers=2) as pool:
            proofs=dict(zip(roles,pool.map(lambda role:call(role,'verify'),roles)))
        assert {v['revision'] for v in proofs.values()}=={REV}
        assert len({v['snapshot'] for v in proofs.values()})==1
        (STATE/'view-proofs.json').write_text(json.dumps(proofs,indent=2)+'\n')
