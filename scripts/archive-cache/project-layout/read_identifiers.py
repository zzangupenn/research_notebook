import os
from pathlib import Path
import gzip,json,re,shlex,subprocess
s=Path(os.environ["ARCHIVE_LAYOUT_STATE"]).resolve()
plan=json.load(gzip.open(s/'plan.json.gz','rt'))
known={src for g in plan['groups'] if any(m in g['reasons'] for m in ('original run name','original study directory','named archived study','named dataset')) and '_J' not in g['experiment'] for _,src in g['aliases']}
marker=re.compile(r'(?i)^(?:.*launch[-_ ]receipt|journal|campaign|launch|reservation|journal[-_ ]receipt|notebook[-_ ]receipt)\.json$')
selected={}
with gzip.open(s/'inventory.jsonl.gz','rt') as f:
    next(f)
    for i,path,kind in map(json.loads,f):
        parts=path.split('/')
        if kind!='file' or not marker.fullmatch(parts[-1]):
            continue
        for diff in (1,2):
            possible='/'.join(parts[:-diff])
            if possible in known:
                selected[path]=possible
                break
remote=r'''
from pathlib import Path
import json,sys,re
root=Path.home()/'Archives'
links=json.load(sys.stdin)
out={}
for path,anchor in links.items():
    p=root/path
    try:
        if p.resolve()!=p or not p.is_file() or p.stat().st_size>196608:
            continue
        doc=json.loads(p.read_text())
    except (OSError,UnicodeError,ValueError):
        continue
    if not isinstance(doc,dict):
        continue
    values={k:str(v) for k,v in doc.items() if k in {'journalId','journal_id','runId','run_id'} and isinstance(v,str)}
    if values:
        out.setdefault(anchor,[]).append([path,values])
print(json.dumps(out))
'''
result=subprocess.run(['ssh','-o','BatchMode=yes','cluster-a','python3 -c '+shlex.quote(remote)],
                      input=json.dumps(selected),capture_output=True,text=True,check=True,timeout=180)
d=json.loads(result.stdout)
(s/'identifiers.json').write_text(json.dumps(d,indent=2))
print('Marker files considered',len(selected),'source scopes with declared identifiers',len(d))
