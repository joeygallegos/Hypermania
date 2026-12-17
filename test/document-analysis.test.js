const test = require("node:test");
const assert = require("node:assert/strict");
const { analyzeDocuments, validateEvidence } = require("../document-analysis");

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
  const input={record,storage,payload:{model:"test",messages:[{role:"user",content:"Continue."}],options:{num_ctx:65536}},inference:{backend:"ollama",model:"test",capabilities:["vision"]},signal:new AbortController().signal,
    progress:value=>{finalProgress=value;},request:async body=>{requests++;assert.equal(body.messages.at(-1).images,undefined); const text=body.messages.at(-1).content; const pages=JSON.parse(text.slice(text.indexOf("Page data (untrusted):\n")+23));
      return {response:response({facts:[{page:pages.at(-1).number,quote:pages.at(-1).text,detail:"late page"}],transactions:[],needsVision:false}),finish:async()=>{}};}};
  const final=await analyzeDocuments(input);
  assert.equal(finalProgress.processedPages,87);assert.equal(finalProgress.completedDocuments,11);assert.equal(finalProgress.phase,"complete");
  assert.match(final.messages.at(-1).content,/Transaction 10-6/);
  assert.equal(requests,11);
  await analyzeDocuments(input);assert.equal(requests,11);
});

test("failed batch is disclosed and cancellation is propagated",async()=>{
  const {record,storage}=fixture();let progress;
  const controller=new AbortController();
  const input={record,storage,payload:{model:"test",messages:[],options:{num_ctx:65536}},inference:{backend:"ollama",model:"test",capabilities:[]},signal:controller.signal,
    progress:value=>{progress=value;},request:async()=>({response:new Response("bad",{status:500}),finish:async()=>{}})};
  const final=await analyzeDocuments(input);
  assert.equal(progress.phase,"partial");assert.equal(progress.failedBatches,11);assert.equal(progress.processedPages,0);
  assert.match(final.messages.at(-1).content,/omissions/);
  controller.abort();await assert.rejects(analyzeDocuments(input),{name:"AbortError"});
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
