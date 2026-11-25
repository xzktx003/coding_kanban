import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerSessionModeRoutes } from "../../apps/server/src/routes/session-mode";
import { registerChatHistoryChannel } from "../../packages/session-runtime/src/codex/chat-history-channel";
import type { HistoryFixtureOptions } from "./session-history-gateway-fixture";

const require = createRequire(resolve("apps/server/package.json"));
const Fastify: typeof import("../../apps/server/node_modules/fastify").default = require("fastify");

/** Actual app gateway and production readonly reader; private fake native, no login/Agent IPC. */
export async function historyGateway(
  delayMs = 900,
  history: HistoryFixtureOptions | null = null,
) {
  const root = await mkdtemp(join(tmpdir(), "session-ux-reader-"));
  const log = join(root, "reads.jsonl");
  const app = Fastify();
  const requests: Array<{ id: string; priority: unknown; at: number }> = [];
  const source = `const fs=require('node:fs');const log=${JSON.stringify(log)};
const history=${JSON.stringify(history)};
const ticks=()=>fs.readFileSync('/proc/self/stat','utf8').split(') ').at(-1).split(' ')[19];
const record=(value)=>fs.appendFileSync(log,JSON.stringify({...value,pid:process.pid,startTicks:ticks(),at:Date.now()})+'\\n');
function longTurn(index) {
  const shortLatest = history.latestPageSize === 1 && index === history.turns - 1;
  const paragraphs = shortLatest ? 0 : index % 7 === 0 ? 24 : index % 3 === 0 ? 10 : 3;
  const text = ["历史会话答复 " + index,
    ...Array.from({length: paragraphs}, (_, i) =>
      "步骤 " + (i + 1) + "。这段历史记录描述当时的工作过程、数据和验收结果。".repeat(18)),
    "历史会话答复结束 " + index].join('\\n\\n');
  const items = [
    {id:"prompt-"+index,type:"userMessage",clientId:null,
      content:[{type:"text",text:"历史会话请求 "+index,text_elements:[]}]},
    {id:"answer-"+index,type:"agentMessage",phase:"final_answer",text},
  ];
  if (index % 5 === 0) items.splice(1,0,{
    id:"tool-"+index,type:"commandExecution",command:"fixture inspection",
    cwd:"/fixture/项目",commandActions:[],status:"completed",exitCode:0,durationMs:1,
    aggregatedOutput:"private-tool-body-for-projection"+"x".repeat(131072),
  });
  if (index < (history.denseTurnsBefore ?? 0)) {
    const activity = Array.from({length:155},(_,item)=>({
      id:"dense-command-"+index+"-"+item,type:"commandExecution",
      command:"fixture inspection "+item,cwd:"/fixture/项目",commandActions:[],
      status:"completed",exitCode:0,durationMs:1,aggregatedOutput:null,
    }));
    const changes = Array.from({length:13},(_,item)=>({
      path:"/fixture/file-"+index+"-"+item+".txt",kind:{type:"add"},
      diff:"@@ -0,0 +1 @@\\n+"+"fixture retained patch ".repeat(850)+"\\n",
    }));
    items.splice(1,0,...activity,{
      id:"dense-patch-"+index,type:"fileChange",status:"completed",changes,
    });
  }
  return {id:"turn-"+index,status:"completed",error:null,startedAt:100+index,
    completedAt:101+index,durationMs:1000,items};
}
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const q=JSON.parse(line);
 if(q.method==='initialize')console.log(JSON.stringify({id:q.id,result:{}}));
 else if(q.method==='thread/turns/list'){
  if(Object.keys(q.params).some(key=>/priority/i.test(key)))process.exit(98);
  const id=q.params.threadId;
  if (history && id==='ux-0') {
    const {cursor,limit,sortDirection,itemsView}=q.params;
    const start=cursor==null?0:Number(cursor.slice('history-page:'.length));
    if (!Number.isSafeInteger(start)||sortDirection!=='desc'||!limit)
      throw Error('unexpected fixture request');
    const size=start===0?Math.min(limit,history.latestPageSize??limit):limit;
    const end=Math.min(start+size,history.turns);
    const repeated=history.repeatFirstEarlierPage&&start===10&&!fs.existsSync(log+'.repeat');
    if(repeated)fs.writeFileSync(log+'.repeat','1');
    const data=Array.from({length:end-start},(_,index)=>longTurn(history.turns-1-start-index));
    const nextCursor=repeated?cursor:end<history.turns?'history-page:'+end:null;
    const response=JSON.stringify({id:q.id,result:{data,nextCursor,backwardsCursor:null}});
    record({id,method:q.method,cursor:cursor??null,limit,itemsView,sortDirection,
      returnedCursor:nextCursor,returnedTurns:data.map(turn=>turn.id),responseBytes:Buffer.byteLength(response)});
    setTimeout(()=>console.log(response),${delayMs});
    return;
  }
  record({id,method:q.method});
  setTimeout(()=>console.log(JSON.stringify({id:q.id,result:{data:[{id:'turn-'+id,status:'completed',items:[{id:'reply-'+id,type:'agentMessage',text:'recent page '+id}],error:null}],nextCursor:null}})),id==='ux-0'||id==='ux-1'?${delayMs}:0);
 }else if(q.method!=='initialized')process.exit(99);
}).on('close',()=>process.exit(0));`;
  registerSessionModeRoutes(app, {
    origin: "http://127.0.0.1:1",
    attachmentRoot: join(root, "uploads"),
    loadDetailChannel: async () => ({
      registerLocalItemDetailChannel: () => {},
      registerLocalChatHistoryChannel: (scope, _data, fallback) =>
        registerChatHistoryChannel(
          scope,
          { launch: { command: process.execPath, args: ["-e", source] } },
          "/api/session/api/codex/thread/turns/list",
          fallback,
        ),
    }),
    fetch: async () => new Response("{}"),
  });
  app.addHook("preHandler", async (request) => {
    requests.push({
      id: (request.body as { threadId: string }).threadId,
      priority: request.headers["x-session-read-priority"],
      at: Date.now(),
    });
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const reads = async () => {
    try {
      return (await readFile(log, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    } catch (error: any) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  };
  return {
    origin: app.listeningOrigin,
    requests,
    reads,
    async close() {
      await app.close();
      const records = await reads();
      const alive: number[] = [];
      for (const record of records) {
        try {
          const stat = await readFile(`/proc/${record.pid}/stat`, "utf8");
          if (stat.split(") ").at(-1)!.split(" ")[19] === record.startTicks)
            alive.push(record.pid);
        } catch {
          /* Owned child has exited. */
        }
      }
      await rm(root, { recursive: true, force: true });
      return { records, alive };
    },
  };
}

const gateway = await historyGateway(
  Number(process.argv[2] ?? 900),
  JSON.parse(process.argv[3] ?? "null"),
);
process.stdout.write(
  JSON.stringify({ ready: true, origin: gateway.origin }) + "\n",
);
const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  const { id, method } = JSON.parse(line);
  const value =
    method === "reads"
      ? await gateway.reads()
      : method === "requests"
        ? gateway.requests
        : await gateway.close();
  process.stdout.write(JSON.stringify({ id, value }) + "\n");
  if (method === "close") {
    lines.close();
    process.exit(0);
  }
}
