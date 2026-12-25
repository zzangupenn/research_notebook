import os
import collections
import gzip
import json
import re
import unicodedata
from functools import lru_cache
from pathlib import Path

STATE=Path(os.environ["ARCHIVE_LAYOUT_STATE"]).resolve()
NOTES=Path(__file__).resolve().parents[3]
PROJECT={}
ID_PROJECT={}
STUDIES={'experiments','reports','runs','results','datasets','dataset','data','campaigns','phase2','benchmarks','collections','collection','releases','followup'}
ROOT_NAMES={}
GENERIC={'archive','releases','backup','backups','artifacts','assets','latest','results','runs','reports','data','dataset','datasets','calibration','checkpoints','cache','source','release','staging','inputs','logs','sandbox','configs','tmp','scripts','archive-index','setup','preflight','dataready','updated-files','verified-selection','verified-checkpoints','repository','workspace'}
SHARED={'archive-index','.git','__pycache__','__MACOSX','node_modules','.venv','.cache','src','vendor','third_party','unclassified','docs'}
UUID=re.compile(r'(?i)(?<![0-9a-f])[0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?(?![0-9a-f])')
EXPLICIT=re.compile(r'(?i)(?<![A-Za-z0-9])([A-Za-z0-9]+)[_-](j\d+|exp_\d+)(?!\d)')
DATE=re.compile(r'^20\d{6}$')
refs={}
uuid_sets=collections.defaultdict(set)
def remember(id,ref,project,title=''):
    if not ref or not project or not re.fullmatch(r'[a-z0-9][a-z0-9-]*',project):
        return
    if not re.fullmatch(r'(?i)[a-z0-9]+_(?:j\d+|exp_\d+)',ref):
        return
    folder=PROJECT.setdefault(project,project)
    ID_PROJECT[ref.split('_',1)[0].lower()]=folder
    ROOT_NAMES[project]=folder
    refs[ref]=(folder,title)
    if id:
        uuid_sets[id.lower()].add(ref)
        uuid_sets[id.lower()[:8]].add(ref)
index=NOTES/'.state/experiment-journal-index/rows.json'
rows=json.loads(index.read_text())['rows'] if index.is_file() else []
for record in rows.values() if isinstance(rows,dict) else rows:
    row=record.get('row',record)
    remember(row.get('id'),row.get('journalId'),row.get('project'),row.get('title',''))
entries_path=STATE/'notebook-experiments.json'
if entries_path.exists():
    for row in json.loads(entries_path.read_text()):
        remember(row.get('id'),row.get('entryCode'),row.get('project'),row.get('title',''))

by_code={ref.lower():ref for ref in refs}
declared={}
identifiers=STATE/'identifiers.json'
if identifiers.exists():
    for anchor,records in json.loads(identifiers.read_text()).items():
        found=set()
        for path,values in records:
            for field,value in values.items():
                if field in ('runId','run_id'):
                    found.update(uuid_sets.get(value.lower(),()))
                else:
                    matches=[ref for ref in refs if ref.lower()==value.lower()]
                    found.update(matches)
        if len(found)==1:
            declared[anchor]=found.pop()

@lru_cache(maxsize=48000)
def embedded(component):
    possible=set()
    for match in UUID.finditer(component):
        uid=match[0].lower()
        if len(uid)>8 or re.search('[a-f]',uid):
            possible.update(uuid_sets.get(uid,()))
    if len(possible)==1:
        return possible.pop(),'Notebook run or entry UUID'
    if possible:
        return None,None
    if re.search(r'(?i)(?:^|[-_])(?:from|parent)[-_]',component):
        return None,None
    for match in EXPLICIT.finditer(component):
        if match[1].lower() not in ID_PROJECT:
            continue
        name=by_code.get(match[1].lower()+'_'+match[2].lower())
        if name:
            possible.add(name)
    return (possible.pop(),'explicit Notebook ID') if len(possible)==1 else (None,None)

def slug(name):
    name=unicodedata.normalize('NFKC',name).strip()
    key=re.sub(r'[^A-Za-z0-9._-]+','-',name).strip('._-')
    return key[:105] or 'unnamed-experiment'

def useful(value):
    return not value.startswith(('.', '__')) and value.lower() not in GENERIC|SHARED|STUDIES and not DATE.fullmatch(value)

def assignment(project,experiment,anchor,reason):
    return project,experiment,anchor,reason

def for_ref(ref,anchor,reason):
    project=refs.get(ref,(next((p for k,p in ID_PROJECT.items() if ref.lower().startswith(k+'_')),'Others'),''))[0]
    return assignment(project,ref,anchor,reason)

def choose(path, kind):
    parts=path.split('/')
    first=parts[0]
    if not path or first in {'.archive-cache','Projects'}:
        return assignment('Others','Archive-metadata',path,'snapshot control metadata')
    for i in range(len(parts),1,-1):
        source='/'.join(parts[:i])
        if source in declared:
            return for_ref(declared[source],source,'archived launch or journal receipt')
    # Use a run or entry reference binding before fallback named collections or source paths.
    for i,component in enumerate(parts[1:],1):
        ref,reason=embedded(component)
        if ref:
            anchor='/'.join(parts[:i+1])
            return for_ref(ref,anchor,reason)
    if first.lower() in ROOT_NAMES and len(parts)>=2 and useful(parts[1]):
        return assignment(ROOT_NAMES[first.lower()],slug(parts[1]),'/'.join(parts[:2]),'original study directory')
    if kind=='dir':
        for i,part in enumerate(parts[1:],1):
            if part.lower() in SHARED:
                return assignment('Others',slug(first),'/'.join(parts[:i+1]),'shared source and infrastructure')
        return None
    if kind!='dir':
        return assignment('Others',slug(first),path,'no confirmed experiment')
    return None

def destination(project,exp,key):
    if key.startswith(project+'/'):
        sub=key.split('/',1)[1]
    else:
        sub=key
    return f'{project}/{exp}/{sub}'

def main():
    groups={}
    anchors={}
    nodes={}
    scan=collections.Counter()
    with gzip.open(STATE/'inventory.jsonl.gz','rt') as stream:
        header=json.loads(next(stream))
        jobs=header['jobs']
        active=None
        for row in map(json.loads,stream):
            idx,path,kind=row
            if not path:
                continue
            scan[kind]+=1
            # The backup producer walks a subtree in lexical preorder. Resolve
            # reused roots and supplemental metadata jobs through known aliases.
            if active and (path==active or path.startswith(active+'/')):
                item=anchors[active]
            else:
                pieces=path.split('/')
                active=next(('/'.join(pieces[:i]) for i in range(len(pieces),0,-1) if '/'.join(pieces[:i]) in anchors),None)
                if active:
                    item=anchors[active]
                else:
                    match=choose(path,kind)
                    if not match:
                        if not jobs[idx]['spec'].get('recursive',True):
                            k=('Others','Archive-metadata')
                            g=groups.setdefault(k,{'aliases':[],'backup':{},'files':0,'reasons':set()})
                            g['backup'].setdefault(idx,set()).add(path)
                        continue
                    project,exp,active,reason=match
                    key=(project,exp)
                    item=anchors[active]=(key,reason)
                    g=groups.setdefault(key,{'aliases':[],'backup':{},'files':0,'reasons':set()})
                    g['reasons'].add(reason)
                    if active and not active.startswith('.archive-cache') and active not in nodes:
                        dest=destination(project,exp,active)
                        nodes[active]=dest
                        g['aliases'].append([dest,active])
            group=groups[item[0]]
            group['backup'].setdefault(idx,set()).add(active)
            if kind in {'file','link'}:
                group['files']+=1
    assert sum(g['files'] for g in groups.values())==scan['file']+scan['link']
    records=[]
    for (project,exp),g in sorted(groups.items()):
        records.append({'project':project,'experiment':exp,'title':refs.get(exp,('', ''))[1],
            'files':g['files'],'aliases':sorted(g['aliases']),'backup':{str(k):sorted(v) for k,v in g['backup'].items()},
            'reasons':sorted(g['reasons'])})
    plan={**header,'groups':records,'inventory_counts':dict(scan)}
    with gzip.open(STATE/'plan.json.gz','wt',compresslevel=3) as f:
        json.dump(plan,f,separators=(',',':'))
    counts=collections.Counter(g['project'] for g in records)
    print('groups',len(records),'aliases',len(nodes),'paths',scan,'projects',dict(counts))
    print('notebook',sum(g['experiment'] in refs for g in records))

if __name__=='__main__':
    main()
