"""Rebuild the organized cluster-a and cluster-c views from the latest verified snapshot."""
import argparse
from datetime import datetime, timezone
import gzip
import json
import os
from pathlib import Path
import subprocess
import sys
from uuid import uuid4

HERE=Path(__file__).resolve().parent
NOTES=HERE.parents[2]
STATE=Path.home()/'.local/state/archive-cache/project-layout'
SSH=['ssh','-o','BatchMode=yes','-o','ConnectTimeout=8']

def execute(name, folder, *args):
    subprocess.run([sys.executable,str(HERE/name),*args],
                   env={**os.environ,'ARCHIVE_LAYOUT_STATE':str(folder)},check=True)

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply',action='store_true',help='Publish both verified view trees')
    parser.add_argument('--verify',type=Path,metavar='WORK_DIR',help='Verify a previously published plan')
    args=parser.parse_args()
    if args.verify:
        execute('publish_views.py',args.verify.resolve(),'verify')
        return
    name=datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')+'-'+uuid4().hex[:8]
    folder=STATE/name
    folder.mkdir(mode=0o700,parents=True)
    print(f'Project layout work directory {folder}',flush=True)
    temporary=folder/'inventory.part'
    with (HERE/'export.py').open('rb') as source,temporary.open('wb') as destination:
        subprocess.run([*SSH,'cluster-c','nice -n 15 python3 -'],stdin=source,stdout=destination,check=True)
    with gzip.open(temporary,'rt') as stream:
        header=json.loads(next(stream))
    assert header['jobs'], header.get('snapshot')
    temporary.rename(folder/'inventory.jsonl.gz')
    list_result=subprocess.run([str(NOTES/'notebook'),'list','--type','experiment','--format','json'],
                               cwd=NOTES,text=True,capture_output=True,check=True)
    entries=json.loads(list_result.stdout)
    assert isinstance(entries,list)
    (folder/'notebook-experiments.json').write_text(json.dumps([
        {k:v.get(k) for k in ('id','entryCode','project','title')} for v in entries
    ])+'\n')
    execute('classify.py',folder)
    execute('read_identifiers.py',folder)
    execute('classify.py',folder)
    execute('publish_views.py',folder,'all' if args.apply else 'prepare')

if __name__=='__main__':
    main()
