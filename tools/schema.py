# Writes schema.txt, the fields of Kubernetes' protobuf messages, from the
# modules k8s.io/api, k8s.io/apimachinery and k8s.io/apiextensions-apiserver:
#   python3 tools/schema.py $(go list -m -f '{{.Dir}}' MODULE...) > schema.txt
import re,glob,sys
want='core/v1 apps/v1 batch/v1 discovery/v1 events/v1 networking/v1 rbac/v1 storage/v1 policy/v1 autoscaling/v1 autoscaling/v2 coordination/v1 scheduling/v1 admissionregistration/v1 authorization/v1 authentication/v1 pkg/apis/meta/v1 pkg/apis/apiextensions/v1'.split()
out=[]
for d in sys.argv[1:]:
    for w in want:
        for f in glob.glob(d+'/'+w+'/generated.proto'):
            t=re.sub(r'//.*','',open(f).read()); pk=re.search(r'package ([\w.]+);',t)[1]
            for m in re.finditer(r'\nmessage (\w+) \{(.*?)\n\}',t,re.S):
                fs=[]
                for x in re.finditer(r'(optional|repeated|map<\s*(\w+)\s*,\s*([\w.]+)\s*>)\s*([\w.]+)?\s+(\w+) = (\d+)',m[2]):
                    if x[1].startswith('map'): ty,k='.'.join([x[3]]),'m'
                    else: ty,k=x[4],'r' if x[1]=='repeated' else 'o'
                    if ty.startswith('.'): ty=ty[1:]
                    if '.' not in ty and ty not in('string','bool','bytes','int32','int64','double','uint32','uint64'): ty=pk+'.'+ty
                    fs.append(f'{x[6]}{k}{x[5]}:{ty}')
                out.append(pk+'.'+m[1]+' '+' '.join(fs))
s='\n'.join(out).replace('k8s.io.api.','@').replace('k8s.io.apimachinery.pkg.','#')
sys.stdout.write("\n"+s)
