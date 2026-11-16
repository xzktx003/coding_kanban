import { lazy, Suspense, useEffect, useState } from "react";
import { Settings2 } from "lucide-react";
import { buttonVariants } from "@session/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@session/components/ui/popover";
import { useWorkspaceStore } from "@session/stores/useWorkspaceStore";
const Panel=lazy(()=>import("./ExecutionLocationPanel").then(module=>({default:module.ExecutionLocationPanel})));
/** The settings and Git lists are loaded only after an explicit gesture. */
export function ExecutionLocationPicker({owner,disabled=false}:{owner:string;disabled?:boolean}){
 const [open,setOpen]=useState(false),root=useWorkspaceStore(state=>state.cwd);
 useEffect(()=>setOpen(false),[owner,root]);
 return <Popover open={open} onOpenChange={setOpen}><PopoverTrigger type="button" disabled={disabled||!root} aria-label="配置本地工作环境" data-composer-workspace-trigger="true" className={buttonVariants({variant:"ghost",size:"sm",className:"min-h-11 h-11 gap-1 px-2 text-xs text-muted-foreground"})}><Settings2 className="h-3.5 w-3.5"/><span className="hidden sm:inline">工作环境</span></PopoverTrigger>{root&&<PopoverContent align="end" side="top" sideOffset={8} aria-label="本地工作环境" className="w-[min(92vw,32rem)] max-w-[calc(100vw-1rem)] p-0"><Suspense fallback={<div role="status" className="p-4 text-sm">正在加载工作环境…</div>}><Panel root={root} owner={owner} onClose={()=>setOpen(false)}/></Suspense></PopoverContent>}</Popover>;
}
