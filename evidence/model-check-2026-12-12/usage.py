import sys,json,glob
for f in sorted(glob.glob(sys.argv[1]+'/*.jsonl')):
    if f.endswith('out.jsonl'): continue
    n=0
    for line in open(f):
        try: e=json.loads(line)
        except: continue
        if e.get('type')=='model_change': print('model_change',e.get('provider'),e.get('modelId'))
        m=e.get('message') or {}
        if e.get('type')=='message' and m.get('role')=='assistant':
            n+=1;u=m.get('usage',{})
            tools=[b.get('name') for b in m.get('content',[]) if isinstance(b,dict) and b.get('type')=='toolCall']
            print(f"call{n} {m.get('provider')}/{m.get('model')} in={u.get('input')} cacheR={u.get('cacheRead')} cacheW={u.get('cacheWrite')} out={u.get('output')} reason={u.get('reasoning')} ms={m.get('durationMs')} think={m.get('thinkingLevel')} stop={m.get('stopReason')} tools={tools} err={(m.get('errorMessage') or '')[:120]}")
