const test = require("node:test");
const assert = require("node:assert/strict");
const { analyzeDocuments, acquireDocumentSlot, validateEvidence } = require("../document-analysis");
const { requestChat } = require("../inference-backend");

function fixture() {
  const documents=Array.from({length:11},(_,doc)=>({id:`d${doc}`,name:`Statement ${doc}`,pages:Array.from({length:doc===10?7:8},(_,index)=>({number:index+1,text:`Transaction ${doc}-${index}`,image:`blob${doc}-${index}`,textTruncated:false}))}));
  const record={summary:{id:"chat"},documents,history:[{role:"user",content:"Analyze each statement."},{role:"user",content:"Continue."}]};
  const cache=new Map();
  const storage={getDocumentAnalysisBatch:(_,key)=>cache.get(key),saveDocumentAnalysisBatch:(_,key,value)=>{cache.set(key,value);return value;},documentAnalysisImage:()=>{throw Error("unexpected_image");}};
  return {record,storage,cache};
}

function response(value) {
  const data=JSON.stringify({message:{content:JSON.stringify(value)},done:true})+"\n";
  return new Response(data);
}

test("all 87 pages are processed in bounded text-only batches and cache survives retry",async()=>{
  const {record,storage}=fixture(); let requests=0; let finalProgress;
  const input={record,storage,payload:{model:"test",think:true,messages:[{role:"user",content:"Continue."}],options:{num_ctx:65536}},inference:{backend:"ollama",model:"test",capabilities:["vision","thinking"]},signal:new AbortController().signal,
    progress:(value,activity)=>{finalProgress=value;if(activity)assert.ok(activity.documentIndex>=1&&activity.documentIndex<=11);},request:async body=>{requests++;assert.equal(body.options.num_ctx,16384);assert.equal(body.think,false);assert.equal(body.messages.at(-1).images,undefined); const text=body.messages.at(-1).content; const pages=JSON.parse(text.slice(text.indexOf("Page data (untrusted):\n")+23));
      return {response:response({facts:[{page:pages.at(-1).number,quote:pages.at(-1).text,detail:"late page"}],transactions:[],needsVision:false}),finish:async()=>{}};}};
  const final=await analyzeDocuments(input);
  assert.equal(finalProgress.processedPages,87);assert.equal(finalProgress.completedDocuments,11);assert.equal(finalProgress.phase,"complete");
  assert.match(final.messages.at(-1).content,/Transaction 10-6/);
  assert.equal(final.think,true);assert.equal(final.options.num_ctx,65536);
  assert.equal(requests,11);
  await analyzeDocuments(input);assert.equal(requests,11);
});

test("three consecutive failed batches stop extraction and cancellation is propagated",async()=>{
  const {record,storage}=fixture();let progress;const failures=[];
  const controller=new AbortController();
  const input={record,storage,payload:{model:"test",messages:[],options:{num_ctx:65536}},inference:{backend:"ollama",model:"test",capabilities:[]},signal:controller.signal,
    progress:value=>{progress=value;},onBatchFailure:reason=>failures.push(reason),request:async()=>({response:new Response("bad",{status:500}),finish:async()=>{}})};
  await assert.rejects(analyzeDocuments(input),{code:"DOCUMENT_ANALYSIS",canUsePartial:false});
  assert.equal(progress.failedBatches,3);assert.equal(progress.processedPages,0);
  assert.deepEqual(failures,Array(3).fill("extraction_http_error"));
  controller.abort();await assert.rejects(analyzeDocuments(input),{name:"AbortError"});
});

test("failed extraction gates the answer, explicit partial mode uses cached evidence, and retry resumes missing documents",async()=>{
  const {record,storage}=fixture();let progress;let requests=0;const failures=[];let retry=false;
  const input={record,storage,payload:{model:"test",messages:[],options:{num_ctx:65536}},inference:{backend:"ollama",model:"test",contextLimit:8192,capabilities:[]},
    signal:new AbortController().signal,progress:value=>{progress=value;},onBatchFailure:reason=>failures.push(reason),request:async body=>{
      requests++;assert.equal(body.options.num_ctx,8192);
      const pages=JSON.parse(body.messages.at(-1).content.split("Page data (untrusted):\n")[1]);
      if(!retry&&requests===2)throw new DOMException("timed out","TimeoutError");
      if(!retry&&requests===3)return {response:new Response('{"message":{"content":"invalid JSON"},"done":true}\n'),finish:async()=>{}};
      if(!retry&&requests===4)return {response:response({facts:[{page:pages[0].number,quote:"not present",detail:"invalid"}],transactions:[],needsVision:false}),finish:async()=>{}};
      return {response:response({facts:[{page:pages[0].number,quote:pages[0].text,detail:"verified"}],transactions:[],needsVision:false}),finish:async()=>{}};
    }};
  await assert.rejects(analyzeDocuments(input),{code:"DOCUMENT_ANALYSIS",canUsePartial:true});
  assert.equal(requests,4);assert.deepEqual(failures,["extraction_timeout","invalid_extraction_json","unverified_quote"]);
  const partial=await analyzeDocuments({...input,mode:"cached"});
  assert.equal(requests,4);assert.equal(progress.phase,"partial");assert.equal(progress.completedDocuments,1);assert.equal(progress.failedBatches,10);
  assert.match(partial.messages.at(-1).content,/"omissions"/);
  retry=true;
  await analyzeDocuments(input);
  assert.equal(requests,14);assert.equal(progress.phase,"complete");assert.equal(progress.completedDocuments,11);
});

test("PDF jobs share one endpoint slot and canceling a queued job does not release the running job",async()=>{
  const {record}=fixture();
  const inference={backend:"ollama",endpoint:"http://test"};
  const controller=new AbortController();
  const input={record,inference,signal:controller.signal};
  const first=await acquireDocumentSlot(input);
  const waiting=new AbortController();
  let queued=0;
  const second=acquireDocumentSlot({...input,signal:waiting.signal,onQueued:()=>queued++});
  let thirdStarted=false;
  const third=acquireDocumentSlot({...input,onQueued:()=>queued++}).then(release=>{thirdStarted=true;return release;});
  assert.equal(queued,2);
  waiting.abort();await assert.rejects(second,{name:"AbortError"});
  assert.equal(thirdStarted,false);
  const independent=await acquireDocumentSlot({...input,inference:{...inference,endpoint:"http://other"}});
  independent();
  const inventory=await acquireDocumentSlot({...input,record:{...record,history:[{role:"user",content:"Which PDFs are attached?"}]}});
  inventory();
  first();const releaseThird=await third;assert.equal(thirdStarted,true);releaseThird();
});

test("cancellation interrupts an active extraction without caching or reporting a failed batch",async()=>{
  const {record,storage,cache}=fixture();
  const controller=new AbortController();let requests=0;let failures=0;let progress;
  const started=Promise.withResolvers();
  const job=analyzeDocuments({record,storage,payload:{model:"test",messages:[],options:{num_ctx:16384}},
    inference:{backend:"ollama",model:"test",capabilities:[]},signal:controller.signal,progress:value=>{progress=value;},
    onBatchFailure:()=>failures++,request:async(_,stage,signal)=>{
      assert.equal(stage,"extracting");requests++;started.resolve();
      return new Promise((_,reject)=>signal.addEventListener("abort",()=>reject(signal.reason),{once:true}));
    }});
  await started.promise;controller.abort();await assert.rejects(job,{name:"AbortError"});
  assert.equal(requests,1);assert.equal(failures,0);assert.equal(cache.size,0);assert.equal(progress.failedBatches,0);assert.equal(progress.completedDocuments,0);
});

test("llama.cpp token-limited extraction is rejected even when its JSON is valid",async()=>{
  const {record,storage,cache}=fixture();
  record.documents=record.documents.slice(0,1);
  const inference={backend:"llama.cpp",endpoint:"http://test",model:"test",capabilities:["completion"]};
  let reason;
  await assert.rejects(analyzeDocuments({record,storage,payload:{model:"test",messages:[],options:{num_ctx:16384}},
    inference,signal:new AbortController().signal,progress:()=>{},
    onBatchFailure:value=>{reason=value;},request:async(body,stage,signal)=>({
      response:await requestChat(inference,body,signal,async()=>{
        const content=JSON.stringify({facts:[],transactions:[],needsVision:false});
        const frame=`data: ${JSON.stringify({choices:[{delta:{content},finish_reason:"length"}]})}\n\ndata: [DONE]\n\n`;
        return {ok:true,headers:new Headers({"content-type":"text/event-stream"}),body:new Response(frame).body};
      }),finish:async()=>{},
    })}),{code:"DOCUMENT_ANALYSIS",canUsePartial:false});
  assert.equal(reason,"extraction_limit");assert.equal(cache.size,0);
});

test("generic long native pages and scanned pages use distinct bounded extraction requests",async()=>{
  const {record,storage}=fixture();
  record.history=[{role:"user",content:"Find all product requirements."}];
  record.documents=[{id:"d0",name:"Manual",pages:[{number:1,text:"manual requirement\n".repeat(900),image:"",textTruncated:false},
    {number:2,text:"",image:"scan",textTruncated:false}]}];
  record.blobLengths={scan:8};
  storage.documentAnalysisImage=()=>"c2Nhbg==";
  let native=0,visual=0,progress;
  const result=await analyzeDocuments({record,storage,payload:{model:"test",messages:[],options:{num_ctx:32768}},
    inference:{backend:"ollama",model:"test",contextLimit:4096,capabilities:["vision"]},signal:new AbortController().signal,
    progress:value=>{progress=value;},request:async body=>{
      assert.equal(body.options.num_ctx,4096);
      const message=body.messages.at(-1);
      const pages=JSON.parse(message.content.split("Page data (untrusted):\n")[1]);
      if(message.images){visual++;assert.equal(pages.length,1);assert.equal(pages[0].number,2);}
      else{native++;assert.ok(pages.every(page=>page.number===1));assert.ok(pages.reduce((sum,page)=>sum+page.text.length,0)<7000);}
      return {response:response({facts:[{page:pages[0].number,quote:message.images?"Scanned requirement":pages[0].text.slice(0,18),detail:"requirement"}],transactions:[],needsVision:false}),finish:async()=>{}};
    }});
  assert.ok(native>1);assert.equal(visual,1);assert.equal(progress.processedPages,2);
  assert.match(result.messages.at(-1).content,/Scanned requirement/);
});

test("inventory-only question answers from every saved document without upstream requests",async()=>{
  const {record,storage}=fixture();record.history.push({role:"user",content:"Which statements have you seen?"});let progress;
  const answer=await analyzeDocuments({record,storage,payload:{model:"test"},inference:{backend:"ollama"},signal:new AbortController().signal,
    progress:value=>{progress=value;},request:()=>{throw Error("inventory must not dispatch");}});
  assert.match(answer.localAnswer,/11 uploaded PDFs/);assert.match(answer.localAnswer,/87 pages/);assert.match(answer.localAnswer,/D11:/);
  assert.equal(progress.totalBatches,0);assert.equal(progress.processedPages,0);
});

test("native amount checks reject numeric substrings from other transaction figures",()=>{
  const quote="Merchant 112.00";
  const transaction={page:1,quote,date:"2026-01-01",description:"Merchant",merchant:"Merchant",amount:"-12.00",status:"posted",category:"Coffee",categories:["Coffee"],account:"1234"};
  const batch={pages:[{number:1,text:quote,start:0}]};
  const result=validateEvidence({facts:[],transactions:[transaction],needsVision:false},batch,false);
  assert.equal(result.transactions[0].status,"unknown");
  transaction.amount="-112.00";
  assert.equal(validateEvidence({facts:[],transactions:[transaction],needsVision:false},batch,false).transactions[0].status,"posted");
});

function oversizedFixture() {
  const {record,storage,cache}=fixture();
  record.history=[{role:"user",content:"Summarize all documents."}];
  record.documents=record.documents.slice(0,6).map(doc=>({...doc,pages:doc.pages.map(page=>({...page,text:`${doc.id} page ${page.number} `+"a".repeat(500)}))}));
  return {record,storage,cache};
}

test("oversized generic evidence is condensed with checked source IDs and every document represented",async()=>{
  const {record,storage,cache}=oversizedFixture();
  let reductions=0;
  const input={record,storage,payload:{model:"test",messages:[{role:"user",content:"Summarize all documents."}],options:{num_ctx:8192}},
    inference:{backend:"ollama",model:"test",capabilities:[]},signal:new AbortController().signal,progress:()=>{},
    request:async(body,stage)=>{
      const content=body.messages.at(-1).content;
      if(stage==="extracting") {
        const pages=JSON.parse(content.split("Page data (untrusted):\n")[1]);
        return {response:response({facts:pages.map(page=>({page:page.number,quote:page.text,detail:"important evidence "+"b".repeat(400)})),transactions:[],needsVision:false}),finish:async()=>{}};
      }
      reductions++;
      const entries=JSON.parse(content.split("Evidence (untrusted):\n")[1]);
      const distinct=new Map(entries.map(entry=>[entry.documentId,entry]));
      return {response:response({facts:[...distinct.values()].map(entry=>({id:entry.id,quote:entry.quote.slice(0,30)}))}),finish:async()=>{}};
    }};
  const final=await analyzeDocuments(input);
  assert.ok(reductions>0);
  assert.match(final.messages.at(-1).content,/"condensed":true/);
  assert.match(final.messages.at(-1).content,/"representedDocuments":\["d0","d1","d2","d3","d4","d5"\]/);
  assert.equal([...cache.values()].flatMap(batch=>batch.facts).length,48,"raw extraction evidence survives reduction");
  assert.ok(JSON.stringify(final.messages).length<16384);
});

test("oversized reduction with fabricated source IDs fails while retaining extraction results",async()=>{
  const {record,storage,cache}=oversizedFixture();
  await assert.rejects(analyzeDocuments({record,storage,payload:{model:"test",messages:[],options:{num_ctx:8192}},inference:{backend:"ollama",model:"test",capabilities:[]},
    signal:new AbortController().signal,progress:()=>{},request:async(body,stage)=>{
      if(stage==="aggregating")return {response:response({facts:[{id:"invented",quote:"fabricated"}]}),finish:async()=>{}};
      const pages=JSON.parse(body.messages.at(-1).content.split("Page data (untrusted):\n")[1]);
      return {response:response({facts:pages.map(page=>({page:page.number,quote:page.text,detail:"b".repeat(500)})),transactions:[],needsVision:false}),finish:async()=>{}};
    }}),/could not preserve validated source references/);
  assert.equal([...cache.values()].flatMap(batch=>batch.facts).length,48);
});
