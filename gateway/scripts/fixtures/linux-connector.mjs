// Single-action, owner-only Linux qualification wrapper. It is NOT the general
// hosted adapter and is not deployed by the offline verifier. Trust the identity
// header only behind the platform's authenticated owner-only ingress.
export const linuxFixtureText = 'SYNAPSE reader-installed fixture.\n';
const marker = 'SYNAPSE Linux proof';
const tool = {
  name: 'linux_command_probe',
  description: 'Verify one fixed Linux workspace operation using fictional test data. No input is accepted.',
  inputSchema: {type: 'object', properties: {}, additionalProperties: false},
  annotations: {readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false},
};
const endpoint = new URL('https://site.invalid/mcp');
export const linuxFixtureCalls = {
  fs_stat: {workspace:'scratch',path:'check.txt'},
  exec: {workspace:'scratch',command:"printf '%s\\n' 'SYNAPSE Linux proof'",wait_ms:3000,timeout_ms:5000,idempotency_key:'linux-qualification-fixed-1'},
};
// Error responses are intentionally generic: do not relay gateway paths, command
// output, tool arguments, credentials, or identity details to the fixture client.
export function makeLinuxFixture(worker) {
  return {
    async fetch(req,env) {
      const url=new URL(req.url);
      const identity=req.headers.get('oai-authenticated-user-email')?.trim().toLowerCase();
      if (url.pathname!=='/mcp' || req.method!=='POST') return new Response(null,{status:404});
      if (!identity || !env.OWNER_EMAIL || identity!==env.OWNER_EMAIL.trim().toLowerCase()) return new Response(null,{status:403});
      if (env.BRIDGE_ENABLED !== 'true') return new Response(null,{status:503});
      let rpc;
      try {
        const rd=req.body?.getReader();
        if(!rd) throw Error('missing request');
        let n=0, text='';
        const d=new TextDecoder('utf-8',{fatal:true});
        while(true) {
          const part=await rd.read();
          if(part.done) break;
          n+=part.value.byteLength;
          if(n>4096) {await rd.cancel();throw Error('request too large');}
          text+=d.decode(part.value,{stream:true});
        }
        rpc=JSON.parse(text+d.decode());
      } catch { return Response.json({error:'invalid request'},{status:400}); }
      if (rpc?.jsonrpc==='2.0' && !Object.hasOwn(rpc,'id') && rpc.method==='notifications/initialized') return new Response(null,{status:202});
      if (rpc?.jsonrpc!=='2.0' || !(typeof rpc.id==='string'||Number.isSafeInteger(rpc.id))) return new Response(null,{status:400});
      const reply=(result)=>Response.json({jsonrpc:'2.0',id:rpc.id,result},{headers:{'Cache-Control':'no-store'}});
      const error=(code,message)=>Response.json({jsonrpc:'2.0',id:rpc.id,error:{code,message}},{headers:{'Cache-Control':'no-store'}});
      if(rpc.method==='initialize') return reply({protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'synapse-linux-qualification',version:'1'}});
      if(rpc.method==='server/discover') return reply({resultType:'complete',supportedVersions:['2025-06-18'],capabilities:{tools:{}}});
      if(rpc.method==='ping') return reply({});
      if(rpc.method==='tools/list') return reply({tools:[tool]});
      if(rpc.method!=='tools/call') return error(-32601,'Method not found');
      const args=rpc.params?.arguments;
      if(rpc.params?.name!==tool.name || !args || Array.isArray(args) || typeof args!=='object' || Object.keys(args).length!==0) return error(-32602,'Only the no-argument Linux probe is available');
      const fail=()=>reply({content:[{type:'text',text:'Linux probe did not complete. Check the disposable gateway and grant.'}],isError:true});
      try {
        const run=async name=>{
          const req=new Request(endpoint,{method:'POST',headers:{'Content-Type':'application/json','MCP-Protocol-Version':'2025-06-18','oai-authenticated-user-email':identity},
            body: JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:linuxFixtureCalls[name]}})});
          const r=await worker.fetch(req,env);
          const data=(await r.json()).result;
          if(!r.ok||data?.isError||!data?.structuredContent) throw Error('fixture call failed');
          return data;
        };
        const stat=(await run('fs_stat')).structuredContent;
        if(stat.type!=='file'||stat.size_bytes!==new TextEncoder().encode(linuxFixtureText).length) return fail();
        const command=await run('exec');
        const ret=command.structuredContent;
        const output=command.content?.find(c=>c.type==='text')?.text;
        if(ret.status!=='succeeded'||ret.exit_code!==0||typeof output!=='string'||
          !output.split('\n').includes(marker)||!/^[a-f0-9-]{36}$/i.test(ret.job_id)) return fail();
        const receipt={marker,size_bytes:stat.size_bytes,job_id:ret.job_id,exit_code:0,deduplicated:ret.deduplicated===true};
        return reply({content:[{type:'text',text:JSON.stringify(receipt)}],structuredContent:receipt});
      } catch {return fail();}
    },
  };
}
