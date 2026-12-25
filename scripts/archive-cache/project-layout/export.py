from pathlib import Path
import gzip,json,subprocess,sys
root=(Path.home()/'ArchiveBackups/cluster-a/latest').resolve(strict=True)
receipt=json.loads((root/'STATUS.json').read_text())
assert receipt['snapshot']==root.name and receipt['stage']=='Complete'
out=gzip.open(sys.stdout.buffer,'wt',compresslevel=2)
def emit(row):
    out.write(json.dumps(row,ensure_ascii=True,separators=(',',':'))+'\n')
jobs=receipt['jobs']
assert all(j['status']=='verified' for j in jobs)
emit({'snapshot':root.name,'jobs':[{k:j[k] for k in ['spec','artifact','sha256','manifest','manifest_sha256','compressed_bytes']} for j in jobs]})
for i,job in enumerate(jobs):
    m=root/job['manifest']
    assert m.is_file()
    with subprocess.Popen(['zstd','-dc','--',str(m)],stdout=subprocess.PIPE) as p:
        contents=json.load(p.stdout)['entries']
        assert p.wait()==0
    prefix=job['spec']['prefix']
    for member,entry in contents.items():
        parts=[p for p in (prefix,member) if p not in ('.','')]
        path='/'.join(parts)
        emit([i,path,entry['type']])
out.close()
