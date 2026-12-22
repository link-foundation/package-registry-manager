from inventory161 import *
versions={(k,n):v for k,n,old,v in (l.split() for l in open('/tmp/versions'))}
for p in files:
 s=p.name
 if s not in ['Cargo.toml','package.json','composer.json','pyproject.toml','global.json','Package.swift','go.mod','pom.xml','Dockerfile','build.gradle.kts','gradle-wrapper.properties'] and p.suffix!='.csproj':continue
 t=p.read_text()
 if s=='Cargo.toml':
  t=t.replace('rust-version = "1.70"','rust-version = "1.100"').replace('rust-version = "1.87"','rust-version = "1.100"')
  for (k,n),v in versions.items():
   if k=='cargo' and n!='links-notation':
    t=re.sub('^('+re.escape(n)+r' = (?:\{ version = )?")[\d.]+(")',lambda m:m[1]+v.split('+')[0]+m[2],t,flags=re.M)
 if s in ('package.json','composer.json'):
  for (k,n),v in versions.items():
   if k!=('npm' if s=='package.json' else 'php') or v=='?' or n=='links-notation':continue
   t=re.sub('("'+re.escape(n)+r'": "\^?)(?:[\d.]+|https://codeload.github.com/[^"]+)(")',lambda m:m[1]+v.lstrip('v')+m[2],t)
  t=re.sub('"php": ">=[0-9.]+"','"php": ">=8.5"',t).replace('>=20.0.0','>=22.18.0')
 if s=='pyproject.toml':
  for (k,n),v in versions.items():
   if k=='pip':t=re.sub('("'+n+r'(?:\[toml\])?>=)[^"]+',lambda m:m[1]+v,t)
  t=t.replace('["hatchling"]','["hatchling>=1.33.0"]').replace('>=3.9','>=3.11').replace('py39','py311').replace('license = {text = "Unlicense"}','license = "Unlicense"')
  t=re.sub('^    "(?:Programming Language :: Python :: 3.(?:9|10)|License :: OSI Approved :: The Unlicense \\(Unlicense\\))",\n','',t,flags=re.M)
 if s=='global.json':t=re.sub('10.0.40[23]','11.0.101',t)
 if p.suffix=='.csproj':
  t=re.sub('PackageReference Include="([^"]+)" Version="[^"]+"',lambda m:f'PackageReference Include="{m[1]}" Version="{versions["nuget",m[1]]}"',t)
  t=re.sub('>net(8|10).0<','>net11.0<',t)
 if s=='go.mod':t=re.sub('^go 1.2[126]','go 1.27.5',t,flags=re.M)
 if s=='Package.swift':t=t.replace('version:5.9','version:6.4')
 if s=='Dockerfile':t=re.sub('node:2[24]-alpine','node:26.15.1-alpine',t)
 if s=='pom.xml':
  for (k,n),v in versions.items():
   if k!='maven':continue
   for old in data[k,n]:
    t=t.replace('>'+old+'<','>'+v+'<') if old!='0.30.0' else re.sub(r'(<artifactId>links-notation</artifactId>\s*<version>)0.30.0',lambda m:m[1]+v,t) if 'benchmark' in str(p) else t
  t=t.replace('>17<','>21<')
 if s=='gradle-wrapper.properties':
  r=json.load(open('/tmp/registry-services.gradle.org'))
  t=re.sub('distributionSha256Sum=.*','distributionSha256Sum='+r['checksum'],t.replace('9.8.2','9.9.4'))
 if s=='build.gradle.kts':
  t=t.replace('1.9.25','2.5.0').replace('2.4.21','2.5.0').replace('0.29.0','0.37.0').replace('9.5.0','9.5.3').replace('8.5.2','9.5.3')
  t=re.sub('    // 2.5.0 is the latest.*\n','',t)
  t=t.replace('import org.jetbrains.kotlin.gradle.plugin.KotlinJsCompilerType.IR\n\n','').replace('js(IR)','js()').replace('com.android.library','com.android.kotlin.multiplatform.library').replace('androidTarget() {\n        publishLibraryVariants("release")','android {\n        namespace = "io.github.linkfoundation.ui"\n        compileSdk = 36\n        minSdk = 21').replace('\nandroid {\n    namespace = "io.github.linkfoundation.ui"\n    compileSdk = 34\n}\n','')
 if t!=p.read_text():p.write_text(t)
