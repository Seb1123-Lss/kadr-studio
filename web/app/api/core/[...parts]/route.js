import { CORE, denied, failure, localRequest } from "../../../../lib/local";
import http from "node:http";
import { Readable } from "node:stream";

// Local Python uses HTTP/1.0. Drain JSON replies before returning, stream media ranges and uploads.
function forward(request,path,isMedia) {
  return new Promise(resolve=>{
    const headers={"X-Kadr-Request":"studio"};
    for(const name of ["range","content-length","content-type","x-filename"]){
      if(request.headers.has(name))headers[name]=request.headers.get(name);
    }
    const fail=()=>resolve(failure(new Error("Nie można odczytać odpowiedzi lokalnego silnika."),503));
    const upstream=http.request(CORE+path,{method:request.method,headers,agent:false},incoming=>{
      const out=new Headers({"Cache-Control":isMedia?"private, max-age=3600":"no-store","X-Content-Type-Options":"nosniff"});
      for(const name of ["content-type","content-length","content-range","accept-ranges"]){
        if(incoming.headers[name])out.set(name,String(incoming.headers[name]));
      }
      if(isMedia){resolve(new Response(Readable.toWeb(incoming),{status:incoming.statusCode,headers:out}));return;}
      const chunks=[];let bytes=0;
      incoming.on("error",fail);
      incoming.on("data",chunk=>{
        bytes+=chunk.length;
        if(bytes>32*1024*1024){incoming.destroy();fail();return;}
        chunks.push(chunk);
      });
      incoming.on("end",()=>resolve(new Response(Buffer.concat(chunks),{status:incoming.statusCode,headers:out})));
    });
    upstream.on("error",fail);
    if(request.body) {
      const body=Readable.fromWeb(request.body);
      body.on("error",()=>upstream.destroy());
      body.pipe(upstream);
    }else upstream.end();
  });
}

async function proxy(request, ctx) {
  const write = request.method === "POST";
  if (!localRequest(request, write)) return denied();
  const { parts } = await ctx.params;
  if (!parts.every(p => p && p !== "." && p !== ".." && !/[\\/\x00-\x1f]/.test(p))) {
    return failure(new Error("Błędna ścieżka."));
  }
  const path = parts.join("/");
  const list = write
    ? [/^api\/(jobs|revise|quote|archive)$/, /^api\/jobs\/[a-f0-9]{32}\/(cancel|retry)$/, /^api\/upload\/(image|audio|video|plan)$/]
    : [/^api\/(status|jobs)$/, /^api\/jobs\/[a-f0-9]{32}$/, /^media\/[a-f0-9]{32}\/.+$/];
  if (!list.some(pattern => pattern.test(path))) return failure(new Error("Nieznana operacja."), 404);
  return forward(request,"/"+parts.map(encodeURIComponent).join("/"),!write&&parts[0]==="media");
}
export const GET = proxy;
export const POST = proxy;
