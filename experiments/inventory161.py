import re,json,subprocess,tomllib,concurrent.futures as cf,collections,xml.etree.ElementTree as ET
from pathlib import Path
out=Path('dev/log/issues/161/pulls/162')
data=collections.defaultdict(set)
def add(k,n,v):data[k,n].add(v)
files=[Path(p) for p in subprocess.check_output(['git','ls-files'],text=True).splitlines()]
for p in files:
 if p.name=='Cargo.toml':
  d=tomllib.loads(p.read_text())
  for key in ('dependencies','dev-dependencies','build-dependencies'):
   for n,v in d.get(key,{}).items():
    if isinstance(v,str):add('cargo',n,v)
    elif 'version' in v:add('cargo',v.get('package',n),v['version'])
 if p.name=='package.json' or p.name=='composer.json':
  d=json.loads(p.read_text())
  def deps(m):
   for n,v in m.items():
    if isinstance(v,dict):deps(v)
    elif n!='php':add('npm' if p.name=='package.json' else 'php',n,v)
  for key in ('dependencies','devDependencies','overrides','require','require-dev'):deps(d.get(key,{}))
 if p.name=='pyproject.toml':
  for n,v in re.findall(r'"([\w-]+)(?:\[toml\])?(>=[^"]+)"',p.read_text()):
   if 'python' not in n:add('pip',n,v)
 if p.suffix=='.csproj':
  for n,v in re.findall(r'PackageReference Include="([^"]+)" Version="([^"]+)"',p.read_text()):add('nuget',n,v)
 if p.name=='go.mod':
  for n,v in re.findall(r'(github.com/\S+) (v\S+)',p.read_text()):add('go',n,v)
 if p.name=='pom.xml':
  for el in ET.fromstring(re.sub(' xmlns="[^"]+"','',p.read_text())).iter():
   if el.tag in ('dependency','plugin') and el.findtext('version'):
    v=el.findtext('version')
    if v.startswith('$'):v=re.search('<'+v[2:-1]+'>([^<]+)',p.read_text())[1]
    add('maven',el.findtext('groupId','org.apache.maven.plugins')+':'+el.findtext('artifactId'),v)
 if str(p).startswith('.github/') and p.suffix=='.yml':
  for n,v in re.findall(r'uses: ([\w.-]+/[\w.-]+)(?:/\w+)?@(\S+)',p.read_text()):add('actions',n,v)
for x in tomllib.loads(Path('rust/Cargo.lock').read_text())['package']:
 if 'source' in x:add('cargo',x['name'],x['version'])
for n,x in json.loads(Path('js/package-lock.json').read_text())['packages'].items():
 if n:add('npm',n.split('node_modules/')[-1],x['version'])
for k,n,v in [('cargo','cargo-audit','0.22.2'),('pip','hatchling','*'),('pip','zizmor','1.32.0'),('actions','pre-commit/pre-commit-hooks','v5.0.0'),('actions','rhysd/actionlint','v1.7.12'),('maven','org.jetbrains.kotlin:kotlin-gradle-plugin','2.4.21'),('maven','com.vanniktech:gradle-maven-publish-plugin','0.37.0'),('maven','com.puppycrawl.tools:checkstyle','10.12.7')]:add(k,n,v)
def fetch(url):return subprocess.check_output(['curl','-fsSL',url],stderr=subprocess.DEVNULL).decode()
def latest(key):
 k,n=key
 try:
  if k=='actions':return subprocess.check_output(['gh','api','repos/'+n+('/commits/master' if n.startswith('dtolnay') else '/releases/latest'),'--jq','.tag_name // .sha'],text=True,stderr=subprocess.DEVNULL).strip()
  if k=='cargo':
   a=n.lower();prefix=(str(len(a)) if len(a)<3 else '3/'+a[0] if len(a)==3 else a[:2]+'/'+a[2:4])
   return next(d['vers'] for d in map(json.loads,reversed(fetch('https://index.crates.io/'+prefix+'/'+a).splitlines())) if not d['yanked'] and '-' not in d['vers'].split('+')[0])
  if k=='npm':return json.loads(fetch('https://registry.npmjs.org/'+n+'/latest'))['version']
  if k=='pip':return json.loads(fetch('https://pypi.org/pypi/'+n+'/json'))['info']['version']
  if k=='go':return json.loads(fetch('https://proxy.golang.org/'+n+'/@latest'))['Version']
  if k=='php':return next(x['version'] for x in json.loads(fetch('https://repo.packagist.org/p2/'+n+'.json'))['packages'][n] if re.fullmatch('v?[0-9.]+',x['version']))
  if k=='nuget':return next(v for v in reversed(json.loads(fetch('https://api.nuget.org/v3-flatcontainer/'+n.lower()+'/index.json'))['versions']) if '-' not in v)
  if k=='maven':return next(v for v in reversed(re.findall('<version>([^<]+)',fetch('https://repo.maven.apache.org/maven2/'+n.split(':')[0].replace('.','/')+'/'+n.split(':')[1]+'/maven-metadata.xml'))) if re.fullmatch('[0-9.]+',v))
 except Exception:return '?'
if __name__=='__main__':
 keys=sorted(data,key=lambda x:(len(x[0]),x))
 with cf.ThreadPoolExecutor(5) as pool,open('/tmp/versions','w') as f:
  for (k,n),v in zip(keys,pool.map(latest,keys)):print(k,n,','.join(sorted(data[k,n])),v,file=f,flush=True)
