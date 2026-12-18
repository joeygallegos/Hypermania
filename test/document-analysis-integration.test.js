const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { openStorage } = require("../storage");

async function listen(server) { server.listen(0,"127.0.0.1");await once(server,"listening");return server.address().port; }

test("retained document job validates saved revision, extracts all batches and exposes terminal progress",async(t)=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),"hypermania-analysis-integration-"));
  const filename=path.join(directory,"test.sqlite");
  const id=randomUUID();const turn=randomUUID();const job=randomUUID();
  const store=openStorage(filename);
  store.saveSettings("preferences",{revision:0,mutationId:randomUUID(),value:{pdfModel:"extractor"}});
  const documents=[{id:"d1",name:"Test PDF",pages:[{number:1,text:"Exact source fact",image:"",textTruncated:false}]}];
  const history=[{role:"user",content:"Review every page",documentIds:["d1"]}];
  const saved={mutationId:randomUUID(),revision:0,schemaVersion:2,summary:{id,threadId:id,title:"Test",model:"mock",revision:0,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()},history,documents,blobLengths:{}};
  store.saveConversation(id,saved);
  const inventoryId=randomUUID();
  store.saveConversation(inventoryId,{...saved,mutationId:randomUUID(),summary:{...saved.summary,id:inventoryId,threadId:inventoryId},history:[{role:"user",content:"Which statements have you seen?",documentIds:["d1"]}]});
  const partialId=randomUUID();
  store.saveConversation(partialId,{...saved,mutationId:randomUUID(),summary:{...saved.summary,id:partialId,threadId:partialId},
    documents:[...documents,{id:"d2",name:"Other PDF",pages:[{number:1,text:"Other source fact",image:"",textTruncated:false}]}],
    history:[{role:"user",content:"Review every page",documentIds:["d1","d2"]}]});
  store.close();
  const calls=[];
  const mock=http.createServer(async(req,res)=>{
    if(req.url==="/api/tags"){res.end(JSON.stringify({models:[{name:"mock"},{name:"extractor"}]}));return;}
    if(req.url==="/api/show"){res.end(JSON.stringify({capabilities:["completion","thinking"],model_info:{"general.architecture":"mock","mock.context_length":8192}}));return;}
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks));calls.push(body);
    const task=body.messages.at(-1).content;
    const content=task.includes("Page data (untrusted):")
      ? JSON.stringify({facts:[{page:1,quote:task.includes("Document d2\n")?"fabricated":"Exact source fact",detail:"verified"}],transactions:[],needsVision:false})
      : "Final answer [D1:p1]";
    res.end(JSON.stringify({message:{content},done:true})+"\n");
  });
  const mockPort=await listen(mock);
  const reservation=http.createServer();const port=await listen(reservation);await new Promise(resolve=>reservation.close(resolve));
  const child=spawn(process.execPath,[path.resolve(__dirname,"../server.js")],{env:{...process.env,PORT:String(port),HYPERMANIA_DATA_FILE:filename,HYPERMANIA_LOG_FILE:path.join(directory,"test.log"),HYPERMANIA_DIAGNOSTICS_CIDR:"127.0.0.1/32",OLLAMA_BASE:`http://127.0.0.1:${mockPort}`}});
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null){const exited=once(child,"exit");child.kill();await exited;}mock.closeAllConnections();await new Promise(resolve=>mock.close(resolve));await fs.rm(directory,{recursive:true,force:true});});
  await new Promise((resolve,reject)=>{let output="";const timer=setTimeout(()=>reject(Error(output)),5000);child.stderr.on("data",chunk=>output+=chunk);child.stdout.on("data",chunk=>{output+=chunk;if(output.includes("Writing debug log")){clearTimeout(timer);resolve();}});});
  const base=`http://127.0.0.1:${port}`;
  const post=(route,body)=>fetch(base+route,{method:"POST",headers:{"Content-Type":"application/json","X-Hypermania-Thread-Id":id,"X-Hypermania-Request-Id":turn},body:JSON.stringify(body)});
  assert.equal((await post("/api/inference/turns",{id:turn,model:"mock"})).status,200);
  const payload={model:"mock",think:true,options:{num_ctx:65536},jobId:job,turnId:turn,savedChat:{id,revision:1},documentAnalysis:{mode:"all"},messages:[{role:"user",content:"Review every page"}]};
  assert.equal((await post("/api/chat/jobs",{...payload,savedChat:{id,revision:2}})).status,409);
  assert.equal((await post("/api/chat/jobs",payload)).status,202);
  let result;
  for(let i=0;i<100;i++){result=await (await fetch(base+`/api/chat/jobs/${job}`)).json();if(result.status!=="running")break;await new Promise(resolve=>setTimeout(resolve,30));}
  assert.equal(result.status,"complete",JSON.stringify(result));
  assert.equal(result.documentProgress.processedPages,1);
  assert.match(result.data,/Final answer/);assert.doesNotMatch(result.data,/verified/);
  assert.equal(calls.length,2);assert.equal(calls.every(call=>call.documentAnalysis===undefined),true);
  assert.equal(calls[0].model,"extractor");assert.equal(calls[0].options.num_ctx,8192);assert.equal(calls[0].think,false);
  assert.equal(calls[1].model,"mock");assert.equal(calls[1].options.num_ctx,65536);assert.equal(calls[1].think,true);
  const attempts=await (await fetch(base+"/api/chat/attempts?hours=1",{headers:{"X-Hypermania-Diagnostics":"1"}})).json();
  assert.equal(attempts.attempts.length,2);assert.notEqual(attempts.attempts[0].attemptId,attempts.attempts[1].attemptId);
  const inventoryJob=randomUUID();
  assert.equal((await post("/api/chat/jobs",{...payload,jobId:inventoryJob,savedChat:{id:inventoryId,revision:1}})).status,202);
  for(let i=0;i<100;i++){result=await (await fetch(base+`/api/chat/jobs/${inventoryJob}`)).json();if(result.status!=="running")break;await new Promise(resolve=>setTimeout(resolve,30));}
  assert.equal(result.status,"complete");assert.match(result.data,/1 uploaded PDFs/);assert.equal(result.documentProgress.totalBatches,0);assert.equal(calls.length,2);
  const afterInventory=await (await fetch(base+"/api/chat/attempts?hours=1",{headers:{"X-Hypermania-Diagnostics":"1"}})).json();
  assert.equal(afterInventory.attempts.length,2,"a local inventory response must not invent an upstream attempt");

  const failedJob=randomUUID();
  assert.equal((await post("/api/chat/jobs",{...payload,jobId:failedJob,savedChat:{id:partialId,revision:1}})).status,202);
  for(let i=0;i<100;i++){result=await (await fetch(base+`/api/chat/jobs/${failedJob}`)).json();if(result.status!=="running")break;await new Promise(resolve=>setTimeout(resolve,30));}
  assert.equal(result.status,"failed");assert.equal(result.canUsePartial,true);assert.equal(result.data,"");
  assert.equal(result.documentProgress.completedBatches,1);assert.equal(result.documentProgress.failedBatches,1);
  assert.equal(calls.length,4,"failed extraction must prevent main synthesis");
  const failedAttempts=await (await fetch(base+"/api/chat/attempts?hours=1",{headers:{"X-Hypermania-Diagnostics":"1"}})).json();
  assert.ok(failedAttempts.attempts.some(attempt=>attempt.jobId===failedJob&&attempt.reason==="unverified_quote"));

  const partialJob=randomUUID();
  assert.equal((await post("/api/chat/jobs",{...payload,jobId:partialJob,savedChat:{id:partialId,revision:1},documentAnalysis:{mode:"cached"}})).status,202);
  for(let i=0;i<100;i++){result=await (await fetch(base+`/api/chat/jobs/${partialJob}`)).json();if(result.status!=="running")break;await new Promise(resolve=>setTimeout(resolve,30));}
  assert.equal(result.status,"complete");assert.equal(result.documentProgress.phase,"partial");
  assert.equal(result.documentProgress.processedPages,1);assert.equal(calls.length,5,"partial analysis dispatches only final synthesis");
  assert.deepEqual(calls.map(call=>call.model),["extractor","mock","extractor","extractor","mock"]);
  assert.match(calls.at(-1).messages.at(-1).content,/"omissions":\[\{"documentId":"d2"/);
});
