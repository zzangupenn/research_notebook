from pathlib import Path
import csv
import ctypes
import fcntl
import gzip
import json
import os
import re
import stat
import sys

role, action, revision=sys.argv[1:]
assert role in ('primary','backup') and re.fullmatch(r'[0-9a-f]{18}',revision)
root=Path.home()/('Archives' if role=='primary' else 'ArchiveBackups/cluster-a')
assert root.is_dir() and root.resolve()==root
view=root/'Projects'
private=root/('.archive-cache/organized-views' if role=='primary' else '.organized-views')
private.mkdir(mode=0o700,parents=True,exist_ok=True)
assert private.resolve()==private and private.stat().st_dev==root.stat().st_dev
work=private/revision
marker='.archive-organized-view.json'

def read_marker(path):
    assert path.is_dir() and not path.is_symlink()
    f=path/marker
    assert f.is_file() and not f.is_symlink()
    data=json.loads(f.read_text())
    assert data['kind']=='archive-project-layout-v1' and data['role']==role
    return data

def compare_snapshot(data):
    if role=='backup':
        actual=(root/'latest').resolve(strict=True)
        assert actual.parent==root and actual.name==data['snapshot'],'Latest backup changed while building the view'

def valid(name):
    parts=name.split('/')
    assert all(part and part not in ('.','..') and not re.search(r'[\x00-\x1f\x7f\\]',part) for part in parts),name
    return name

def table(path,headers,rows):
    with path.open('w',encoding='utf-8',newline='') as f:
        out=csv.writer(f,delimiter='\t')
        out.writerow(headers)
        out.writerows(rows)

def write_text(path, body):
    path.write_text(body,encoding='utf-8')
    path.chmod(0o644 if role=='primary' else 0o600)

def verify(path):
    info=read_marker(path)
    assert info['revision']==revision
    if role=='backup':
        snapshot=root/info['snapshot']
        assert snapshot.is_dir() and not snapshot.is_symlink()
        rows=0
        with (path/'REFERENCES.tsv').open() as f:
            for r in csv.DictReader(f,delimiter='\t'):
                x=path/valid(r['organized_path'])
                y=snapshot/valid(r['snapshot_path'])
                a,b=x.lstat(),y.lstat()
                assert stat.S_ISREG(a.st_mode) and (a.st_dev,a.st_ino,a.st_size)==(b.st_dev,b.st_ino,b.st_size),x
                rows+=1
        assert rows==info['backup_links']
    else:
        rows=0
        with (path/'REFERENCES.tsv').open() as f:
            for r in csv.DictReader(f,delimiter='\t'):
                x=valid(r['organized_path'])
                p=path/x
                origin=root/valid(r['archive_key'])
                expected=os.path.relpath(origin,(view/x).parent)
                assert p.is_symlink() and os.readlink(p)==expected and os.path.lexists(origin),p
                if path==view:
                    assert os.path.abspath((view/x).parent/os.readlink(p))==str(origin)
                rows+=1
        assert rows==info['archive_aliases']
    return info

def primary_data(plan, directory):
    references=[]
    for group in plan['groups']:
        for key,target in group['aliases']:
            location=directory/valid(key)
            origin=root/valid(target)
            assert not target.startswith(('.archive-cache/','Projects/')) and os.path.lexists(origin),target
            location.parent.mkdir(parents=True,exist_ok=True)
            location.symlink_to(os.path.relpath(origin,(view/key).parent))
            references.append((key,target))
    table(directory/'REFERENCES.tsv',('organized_path','archive_key'),references)
    return len(references)

def backup_data(plan,directory):
    snapshot=root/plan['snapshot']
    assert snapshot.parent==root and snapshot.is_dir() and not snapshot.is_symlink()
    status=json.loads((snapshot/'STATUS.json').read_text())
    assert status['stage']=='Complete' and status['snapshot']==plan['snapshot']
    stored={j['artifact']:j for j in status['jobs']}
    links=[]
    for group in plan['groups']:
        group_path=valid(f"{group['project']}/{group['experiment']}")
        rows=[]
        for i,origins in sorted(group['backup'].items(),key=lambda x:int(x[0])):
            job=plan['jobs'][int(i)]
            j=stored[job['artifact']]
            assert j['status']=='verified'
            for field in ('manifest','sha256','manifest_sha256','compressed_bytes','spec'):
                assert j[field]==job[field]
            prefix=job['spec']['prefix']
            for field in ('artifact','manifest'):
                source=snapshot/valid(job[field])
                relative=f"{group_path}/bundles/{job[field]}"
                dest=directory/valid(relative)
                dest.parent.mkdir(parents=True,exist_ok=True)
                assert source.is_file() and source.resolve()==source
                if field=='artifact':
                    assert source.stat().st_size==job['compressed_bytes']
                else:
                    assert source.stat().st_size>0
                os.link(source,dest,follow_symlinks=False)
                links.append((relative,job[field]))
            for origin in origins:
                if not origin or origin==prefix or prefix.startswith(origin+'/'):
                    selector='.'
                elif prefix=='.':
                    selector=origin
                elif origin.startswith(prefix+'/'):
                    selector=origin[len(prefix)+1:]
                else:
                    raise ValueError(f'Invalid restore prefix {prefix} for {origin}')
                rows.append((job['artifact'],job['manifest'],job['sha256'],job['manifest_sha256'],
                             prefix,selector,origin,job['spec']['kind']))
        info=directory/group_path
        info.mkdir(parents=True,exist_ok=True)
        table(info/'RESTORE.tsv',
              ('bundle_below_bundles','manifest_below_bundles','bundle_sha256','manifest_sha256',
               'original_archive_prefix','member_prefix','original_archive_path','format'),rows)
    table(directory/'REFERENCES.tsv',('organized_path','snapshot_path'),links)
    return len(links)

def prepare():
    if view.exists() and read_marker(view)['revision']==revision:
        return verify(view)
    if work.exists():
        return verify(work)
    with gzip.open(sys.stdin.buffer,'rt') as f:
        plan=json.load(f)
    assert re.fullmatch(r'\d{8}T\d{6}Z',plan['snapshot'])
    compare_snapshot(plan)
    stage=private/(revision+'-building-'+str(os.getpid()))
    stage.mkdir(mode=0o700)
    links=primary_data(plan,stage) if role=='primary' else backup_data(plan,stage)
    table(stage/'CATALOG.tsv',('project','experiment','title','file_and_link_paths','archive_references','backup_bundles','matched_by'),
          ((g['project'],g['experiment'],g['title'],g['files'],len(g['aliases']),len(g['backup']),','.join(g['reasons']))
           for g in plan['groups']))
    body=f'# Research archives by project\n\nVerified backup snapshot `{plan["snapshot"]}`.\n\n'
    if role=='primary':
        body+='Browse by project and experiment. `REFERENCES.tsv` maps each organized path to its original cluster-a archive key. Use the original key for editing and publication.\n'
    else:
        body+='Each experiment folder contains verified compressed bundles and `RESTORE.tsv` with the original restore prefix, member scope, and SHA-256. Some bundles cover multiple experiments. Extract from the listed member prefix into an empty staging directory. Verify the bundle and manifest against their recorded SHA-256 before a restore.\n'
    body+='\nUse `CATALOG.tsv` for the experiment index. Shared and unidentified material is under `Others`.\n'
    write_text(stage/'README.md',body)
    data={'kind':'archive-project-layout-v1','role':role,'revision':revision,'snapshot':plan['snapshot'],
          'experiment_groups':len(plan['groups']),'inventory_counts':plan['inventory_counts'],
          'archive_aliases':links if role=='primary' else 0,'backup_links':links if role=='backup' else 0}
    write_text(stage/marker,json.dumps(data,indent=2)+'\n')
    stage.chmod(0o755 if role=='primary' else 0o700)
    data=verify(stage)
    stage.rename(work)
    return data

def promote():
    if work.exists():
        data=verify(work)
        compare_snapshot(data)
        if view.exists() or view.is_symlink():
            old=read_marker(view)
            if old['revision']==revision:
                return verify(view)
            renameat2=ctypes.CDLL(None,use_errno=True).renameat2
            if renameat2(-100,os.fsencode(work),-100,os.fsencode(view),2):
                raise OSError(ctypes.get_errno(),'Atomic project view swap failed')
            work.rename(private/(old['revision']+'-previous'))
        else:
            work.rename(view)
    return verify(view)

with (private/'write.lock').open('a') as lock:
    fcntl.flock(lock,fcntl.LOCK_EX if action!='verify' else fcntl.LOCK_SH)
    result={'prepare':prepare,'promote':promote,'verify':lambda:verify(view)}[action]()
print(json.dumps(result))
