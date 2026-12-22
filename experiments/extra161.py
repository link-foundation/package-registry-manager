from inventory161 import *
data.clear()
for p in files:
 if str(p).startswith('tests/fixtures/') and p.suffix in ('.yml','.yaml'):
  for n,v in re.findall(r'uses: ([\w.-]+/[\w.-]+)(?:/\w+)?@(\S+)',p.read_text()):add('actions',n,v)
for k,n,v in [('maven','com.pinterest.ktlint:ktlint-cli','1.8.0'),('actions','JLLeitschuh/ktlint-gradle','14.2.0'),('cargo','ureq','2'),('cargo','rust-script','unversioned'),('npm','npm','11'),('npm','bun','latest')]:add(k,n,v)
before={(k,n):v for k,n,old,v in (l.split() for l in open('/tmp/versions'))}
for (k,n),old in data.items():
 v=before.get((k,n)) or latest((k,n))
 if n=='github/codeql-action':v='v4.39.7'
 print(k,n,','.join(sorted(old)),v,flush=True)
