import {useState} from "react";
import {act,cleanup,fireEvent,render,screen,waitFor} from "@testing-library/react";
import {MemoryRouter} from "react-router-dom";
import {afterEach,expect,it,vi} from "vitest";
import {LoraResources} from "./LoraResources";
import {notifyLoraEnvironmentChanged,useLoraPreparation,type LibraryLora} from "../lib/loraLibrary";
import type {RequirementLora} from "../lib/types";

const sha="a".repeat(64), other="b".repeat(64);
const asset:LibraryLora={id:sha,sha256:sha,name:"墨线",file_name:`anima_library/${sha}.safetensors`,relative_path:"墨线.safetensors",family:"anima",model_profiles:[],weight:.75,clip_weight:null,trigger_words:["ink"],present:true,valid:true,error:"",size_bytes:100};
const manual:RequirementLora={logical_id:"old",file_name:"old.safetensors",weight:1,trigger_words:[],required:true,source:{kind:"user"}};
function Harness({remote}:{remote:string}){
  const [items,setItems]=useState<RequirementLora[]>([manual]);
  const prep=useLoraPreparation(remote,items);
  return <MemoryRouter><LoraResources items={items} onChange={setItems} model="anima_turbo_v1_1" family="anima" preparation={prep}/><button type="button" onClick={()=>void prep.verifyCurrent().catch(()=>{})}>生成前复核</button><output aria-label="选中数据">{JSON.stringify(items)}</output></MemoryRouter>;
}
afterEach(()=>{cleanup();vi.restoreAllMocks();});
const idlePreparation={state:"idle" as const,blocked:false,message:"",retry:vi.fn(),verifyCurrent:async()=>{}};
it("offers template switching inside the frozen resource area without unlocking fields until the parent detaches it",()=>{
  const switchTemplate=vi.fn();
  const props={items:[manual],model:"anima_turbo_v1_1",family:"anima" as const,preparation:idlePreparation,onChange:vi.fn(),frozen:true};
  const view=render(<MemoryRouter><LoraResources {...props} onEditSnapshot={switchTemplate}/></MemoryRouter>);
  const switchButton=screen.getByRole("button",{name:"切换模板并编辑 LoRA"});
  expect(screen.getByRole("button",{name:"从库中选择"})).toBeDisabled();
  fireEvent.click(switchButton);
  expect(switchTemplate).toHaveBeenCalledOnce();
  expect(screen.getByRole("checkbox",{name:"启用 old.safetensors"})).toBeDisabled();
  view.rerender(<MemoryRouter><LoraResources {...props} onEditSnapshot={switchTemplate} disabled/></MemoryRouter>);
  expect(switchButton).toBeDisabled();
  view.rerender(<MemoryRouter><LoraResources {...props}/></MemoryRouter>);
  expect(screen.getByRole("button",{name:"切换模板并编辑 LoRA"})).toBeDisabled();
  expect(screen.getByText(/没有可用的兼容模板/)).toBeVisible();
});
it("keeps model strength visible while manual filenames, trigger words and optional text-encoder weight stay in details",()=>{
  const props={items:[manual],model:"anima_turbo_v1_1",family:"anima" as const,preparation:idlePreparation,onChange:vi.fn()};
  const view=render(<MemoryRouter><LoraResources {...props}/></MemoryRouter>);
  expect(screen.getByRole("spinbutton",{name:"权重"})).toBeVisible();
  const disclosure=screen.getByText("高级设置").closest("details")!;
  expect(disclosure.open).toBe(false);
  expect(disclosure).toContainElement(screen.getByLabelText("文本编码器权重"));
  expect(disclosure).toContainElement(screen.getByLabelText("文件名"));
  expect(disclosure).toContainElement(screen.getByLabelText("触发词（每行一项）"));
  view.rerender(<MemoryRouter><LoraResources {...props} family="moss"/></MemoryRouter>);
  expect(screen.queryByLabelText("文本编码器权重")).toBeNull();
});
it("prepares only enabled library files, preserves manual rows and rechecks a changed environment",async()=>{
  const posts:{url:string;body:unknown}[]=[];
  vi.spyOn(globalThis,"fetch").mockImplementation(async(input,options)=>{
    const url=String(input);
    if(url.endsWith("/sync")){posts.push({url,body:JSON.parse(String(options?.body))});return Response.json({id:"job",state:"queued"});}
    if(url.endsWith("/jobs/job"))return Response.json({id:"job",state:"completed",environment_signature:"sig",results:[{sha256:sha,cached:true,installed:true}]});
    return Response.json({root_path:"loras",items:[asset,{...asset,id:other,sha256:other,family:"moss",name:"MOSS 专用"}]});
  });
  const view=render(<Harness remote="first"/>);
  fireEvent.click(screen.getByRole("button",{name:"从库中选择"}));
  fireEvent.click(await screen.findByRole("button",{name:"添加 墨线"}));
  await screen.findByText(/当前环境已就绪/);
  expect(posts.map(p=>p.body)).toEqual([{sha256s:[sha]}]);
  expect(screen.queryByRole("button",{name:"添加 MOSS 专用"})).toBeNull();
  fireEvent.click(screen.getByRole("button",{name:"上移 墨线"}));
  expect(JSON.parse(screen.getByRole("status",{name:"选中数据"}).textContent!)[0]).toMatchObject({logical_id:"library:"+sha,weight:.75});
  fireEvent.click(screen.getByRole("checkbox",{name:"启用 墨线"}));
  view.rerender(<Harness remote="second"/>);
  expect(posts).toHaveLength(1);
  fireEvent.click(screen.getByRole("checkbox",{name:"启用 墨线"}));
  await waitFor(()=>expect(posts[1]?.url).toContain("/second/sync"));
  expect(JSON.parse(screen.getByRole("status",{name:"选中数据"}).textContent!)[1]).toEqual(manual);
});
it("lets the user retry a failed preparation and rechecks an enabled item on reconnect",async()=>{
  let attempts=0;
  vi.spyOn(globalThis,"fetch").mockImplementation(async input=>{
    const url=String(input);
    if(url.endsWith("/sync")){
      attempts++;
      return Response.json(attempts===1 ? {id:"job1",state:"failed",error:"运行时断开",results:[{sha256:sha,cached:true,installed:true}]} : {id:"ready",state:"completed",environment_signature:"sig",results:[{sha256:sha,cached:true,installed:true}]});
    }
    return Response.json({root_path:"loras",items:[asset]});
  });
  render(<Harness remote="same-address"/>);
  fireEvent.click(screen.getByRole("button",{name:"从库中选择"}));
  fireEvent.click(await screen.findByRole("button",{name:"添加 墨线"}));
  await screen.findByText(/运行时断开/);
  expect(screen.queryByText(/当前环境可用/)).toBeNull();
  fireEvent.click(screen.getByRole("button",{name:"重试准备"}));
  await screen.findByText(/当前环境已就绪/);
  fireEvent(window,new Event("online"));
  await waitFor(()=>expect(attempts).toBe(3));
});
it.each(["same-tab","other-tab"])("discards an older job after %s settings replace a session under the same profile ID",async origin=>{
  let old:((r:Response)=>void)|undefined, attempts=0;
  vi.spyOn(globalThis,"fetch").mockImplementation(async input=>{
    const url=String(input);
    if(url.endsWith("/sync"))return Response.json({id:++attempts===1?"old":"new",state:"queued"});
    if(url.endsWith("/jobs/old"))return new Promise(resolve=>{old=resolve;});
    if(url.endsWith("/jobs/new"))return Response.json({id:"new",state:"failed",error:"新环境没有缓存",results:[{sha256:sha,cached:true,installed:true}]});
    return Response.json({root_path:"loras",items:[asset]});
  });
  render(<Harness remote="same-address"/>);
  fireEvent.click(screen.getByRole("button",{name:"从库中选择"}));
  fireEvent.click(await screen.findByRole("button",{name:"添加 墨线"}));
  await waitFor(()=>expect(old).toBeDefined());
  if(origin==="same-tab")act(()=>notifyLoraEnvironmentChanged("same-address"));
  else fireEvent(window,new StorageEvent("storage",{key:"anima-lora-connection-changed",newValue:JSON.stringify(["same-address","new"])}));
  await screen.findByText(/新环境没有缓存/);
  await act(async()=>old!(Response.json({id:"old",state:"completed",environment_signature:"old",results:[{sha256:sha,cached:true,installed:true}]})));
  expect(screen.queryByText(/当前环境已就绪|当前环境可用/)).toBeNull();
  expect(attempts).toBe(2);
});
it("throttles rapid focus checks and still rechecks signature before submit",async()=>{
  let signature="original", checks=0, attempts=0;
  vi.spyOn(globalThis,"fetch").mockImplementation(async input=>{
    const url=String(input);
    if(url.endsWith("/identity")){checks++;return Response.json({signature});}
    if(url.endsWith("/sync")){attempts++;return Response.json({id:"job",state:"completed",environment_signature:signature,results:[{sha256:sha,cached:true,installed:true}]});}
    return Response.json({root_path:"loras",items:[asset]});
  });
  render(<Harness remote="same-address"/>);
  fireEvent.click(screen.getByRole("button",{name:"从库中选择"}));
  fireEvent.click(await screen.findByRole("button",{name:"添加 墨线"}));
  await screen.findByText(/当前环境已就绪/);
  // Immediate focus right after sync completes should be throttled (no redundant /identity storm).
  fireEvent(window,new Event("focus"));
  expect(checks).toBe(0);
  expect(attempts).toBe(1);
  // Explicit pre-submit verifyCurrent always checks live signature and triggers re-sync on mismatch.
  signature="replacement";
  fireEvent.click(screen.getByRole("button",{name:"生成前复核"}));
  await waitFor(()=>expect(checks).toBe(1));
  await waitFor(()=>expect(attempts).toBe(2));
});

it("keeps copied user workflows with lora_extension_supported ordered and isolates unscoped LoRAs on Anima 2.9B",async()=>{
  const scoped29 = {...asset, id: other, sha256: other, name: "2.9B 专用", model_profiles: ["anima_2_9b_preview_v1"]};
  vi.spyOn(globalThis,"fetch").mockResolvedValue(Response.json({root_path:"loras",items:[asset, scoped29]}));
  const userTarget = {
    remote_profile_id: "r1",
    remote_display_name: "Local",
    workflow_profile_id: "user:copy-1",
    workflow_display_name: "副本",
    workflow_origin: "user",
    lora_extension_supported: true,
    lora_slot_order: [],
    compatible_model_profiles: ["anima_2_9b_preview_v1"],
  };
  render(<MemoryRouter><LoraResources items={[manual]} onChange={vi.fn()} model="anima_2_9b_preview_v1" family="anima" preparation={idlePreparation} target={userTarget as never}/></MemoryRouter>);
  expect(screen.queryByText(/此工作流使用固定插槽/)).toBeNull();
  expect(screen.getByRole("button",{name:"上移 old.safetensors"})).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button",{name:"从库中选择"}));
  expect(await screen.findByRole("button",{name:"添加 2.9B 专用"})).toBeInTheDocument();
  expect(screen.queryByRole("button",{name:"添加 墨线"})).toBeNull();
});

it("filters by category tab including pose_r18, searches Chinese summary/tags, and shows weight hints on selected cards",async()=>{
  const sliderAsset:LibraryLora={
    ...asset,
    id:sha,
    sha256:sha,
    name:"仰俯角滑块",
    category:"slider",
    summary:"控制低角仰拍与高角俯拍",
    weight_hint:"-1.5 ~ +1.5（负=仰拍 正=俯拍）",
    tags:["仰拍","俯拍"],
    weight:0.8,
  };
  const r18Asset:LibraryLora={
    ...asset,
    id:other,
    sha256:other,
    name:"双腿缠腰姿势",
    category:"pose_r18",
    summary:"双腿紧锁缠腰互动体位",
    weight_hint:"0.7 ~ 1.0",
    tags:["R18","体位"],
    weight:0.85,
  };
  vi.spyOn(globalThis,"fetch").mockResolvedValue(Response.json({root_path:"loras",items:[sliderAsset,r18Asset]}));
  function PickerHarness(){
    const [items,setItems]=useState<RequirementLora[]>([]);
    return <MemoryRouter><LoraResources items={items} onChange={setItems} model="anima_turbo_v1_2b" family="anima" preparation={idlePreparation}/></MemoryRouter>;
  }
  render(<PickerHarness/>);
  fireEvent.click(screen.getByRole("button",{name:"从库中选择"}));
  expect(await screen.findByRole("button",{name:"添加 仰俯角滑块"})).toBeInTheDocument();
  expect(screen.getAllByText("控制低角仰拍与高角俯拍")[0]).toBeVisible();
  fireEvent.click(screen.getByRole("tab",{name:/姿势\/R18/}));
  expect(screen.getByRole("button",{name:"添加 双腿缠腰姿势"})).toBeInTheDocument();
  expect(screen.queryByRole("button",{name:"添加 仰俯角滑块"})).toBeNull();
  fireEvent.click(screen.getByRole("tab",{name:/全部/}));
  fireEvent.click(screen.getByRole("button",{name:"添加 仰俯角滑块"}));
  expect(screen.getByText(/建议：-1\.5 ~ \+1\.5（负=仰拍 正=俯拍）/)).toBeVisible();
});

it("filters by subcategory, warns on same-conflict-group stacking, and supports keeping only latest or replacing similar",async()=>{
  const styleA:LibraryLora={
    ...asset,
    id:sha,
    sha256:sha,
    name:"画师A风格",
    category:"style",
    subcategory:"画师风格",
    conflict_group:"pose_scene",
    summary:"日系清透厚涂",
    weight:0.8,
  };
  const styleB:LibraryLora={
    ...asset,
    id:other,
    sha256:other,
    name:"画师B风格",
    category:"style",
    subcategory:"厚涂质感",
    conflict_group:"pose_scene",
    summary:"油画质感笔触",
    weight:0.85,
  };
  vi.spyOn(globalThis,"fetch").mockResolvedValue(Response.json({root_path:"loras",items:[styleA,styleB]}));
  function ConflictHarness(){
    const [items,setItems]=useState<RequirementLora[]>([]);
    return <MemoryRouter><LoraResources items={items} onChange={setItems} model="anima_turbo_v1_2b" family="anima" preparation={idlePreparation}/><output aria-label="已选结果">{JSON.stringify(items.filter(i=>i.enabled!==false).map(i=>i.sha256))}</output></MemoryRouter>;
  }
  render(<ConflictHarness/>);
  fireEvent.click(screen.getByRole("button",{name:"从库中选择"}));
  expect(await screen.findByRole("button",{name:"添加 画师A风格"})).toBeInTheDocument();

  // Filter by category then subcategory
  fireEvent.click(screen.getByRole("tab",{name:/画风/}));
  fireEvent.click(screen.getByRole("button",{name:/厚涂质感/}));
  expect(screen.getByRole("button",{name:"添加 画师B风格"})).toBeInTheDocument();
  expect(screen.queryByRole("button",{name:"添加 画师A风格"})).toBeNull();

  // Reset to all subcategories and add both style LoRAs
  fireEvent.click(screen.getByRole("button",{name:"全部细分"}));
  fireEvent.click(screen.getByRole("button",{name:"添加 画师A风格"}));
  fireEvent.click(screen.getByRole("button",{name:"添加 画师B风格"}));
  fireEvent.click(screen.getByRole("button",{name:"完成"}));

  // Conflict warning appears with 1-click "仅留最新" (non-destructively disables earlier item)
  expect(screen.getByText(/同时启用了 2 项.*画师A风格/)).toBeVisible();
  fireEvent.click(screen.getByRole("button",{name:"仅留最新"}));
  expect(JSON.parse(screen.getByRole("status",{name:"已选结果"}).textContent!)).toEqual([other]);

  // Remove disabled styleA, reopen picker, and use 1-click "替换" from preview pane
  fireEvent.click(screen.getByRole("button",{name:"移除 画师A风格"}));
  fireEvent.click(screen.getByRole("button",{name:"从库中选择"}));
  fireEvent.click((await screen.findAllByText("画师A风格"))[0]);
  fireEvent.click(screen.getByRole("button",{name:/替换「画师B风格」/}));
  expect(JSON.parse(screen.getByRole("status",{name:"已选结果"}).textContent!)).toEqual([sha]);
});

it("caches confirmed LoRAs and installed_inventory per remote so switching never re-syncs or locks generation",async()=>{
  const syncCalls:string[][]=[];
  const secondAsset:LibraryLora={...asset,id:other,sha256:other,name:"细线"};
  vi.spyOn(globalThis,"fetch").mockImplementation(async(input,options)=>{
    const url=String(input);
    if(url.endsWith("/sync")){
      const body=JSON.parse(String(options?.body));
      syncCalls.push(body.sha256s);
      return Response.json({
        id:"job-inv",
        state:"completed",
        environment_signature:"sig-1",
        installed_inventory:[sha,other],
        results:body.sha256s.map((s:string)=>({sha256:s,cached:true,installed:true})),
      });
    }
    return Response.json({root_path:"loras",items:[asset,secondAsset]});
  });
  function SwitchHarness(){
    const [items,setItems]=useState<RequirementLora[]>([]);
    const prep=useLoraPreparation("colab-fast",items);
    return <MemoryRouter>
      <LoraResources items={items} onChange={setItems} model="anima_turbo_v1_2b" family="anima" preparation={prep}/>
      <output aria-label="阻塞状态">{String(prep.blocked)}</output>
    </MemoryRouter>;
  }
  render(<SwitchHarness/>);
  fireEvent.click(screen.getByRole("button",{name:"从库中选择"}));
  fireEvent.click(await screen.findByRole("button",{name:"添加 墨线"}));
  // Never blocks while preparing
  expect(screen.getByRole("status",{name:"阻塞状态"}).textContent).toBe("false");
  await screen.findByText(/当前环境已就绪/);
  expect(syncCalls).toEqual([[sha]]);

  // Now switch to 细线 (already learned via installed_inventory) -> ZERO additional /sync calls!
  fireEvent.click(screen.getByRole("button",{name:"添加 细线"}));
  fireEvent.click(screen.getByRole("button",{name:"完成"}));
  await screen.findByText(/当前环境已就绪/);
  expect(syncCalls).toEqual([[sha]]);
});

it("shows turbo compatibility badges, hides avoid-turbo items when checked, warns on turbo, and displays auto-injected triggers",async()=>{
  const avoidAsset:LibraryLora={
    ...asset,
    id:sha,
    sha256:sha,
    name:"画师Kanzarin",
    category:"style",
    turbo_compat:"avoid",
    recommended_models:"Anima Aesthetic / Base（不适合 Turbo）",
    trigger_words:["@k4nz4r1n"],
  };
  const goodAsset:LibraryLora={
    ...asset,
    id:other,
    sha256:other,
    name:"通用滑块",
    category:"slider",
    turbo_compat:"good",
    recommended_models:"Anima 2B 全系（含 Turbo）",
    trigger_words:[],
  };
  vi.spyOn(globalThis,"fetch").mockResolvedValue(Response.json({root_path:"loras",items:[avoidAsset,goodAsset]}));
  function CompatHarness(){
    const [items,setItems]=useState<RequirementLora[]>([]);
    return <MemoryRouter><LoraResources items={items} onChange={setItems} model="anima_turbo_v1_2b" family="anima" preparation={idlePreparation}/></MemoryRouter>;
  }
  render(<CompatHarness/>);
  fireEvent.click(screen.getByRole("button",{name:"从库中选择"}));
  expect(await screen.findByRole("button",{name:"添加 画师Kanzarin"})).toBeInTheDocument();
  expect(screen.getAllByText(/不适合 Turbo/).length).toBeGreaterThan(0);

  // Filter out avoid-turbo items
  fireEvent.click(screen.getByLabelText("隐藏不适合 Turbo"));
  expect(screen.queryByRole("button",{name:"添加 画师Kanzarin"})).toBeNull();
  expect(screen.getByRole("button",{name:"添加 通用滑块"})).toBeInTheDocument();

  // Uncheck and add avoid-turbo LoRA on Turbo model -> triggers auto-inject preview & Turbo warning
  fireEvent.click(screen.getByLabelText("隐藏不适合 Turbo"));
  fireEvent.click(screen.getByRole("button",{name:"添加 画师Kanzarin"}));
  fireEvent.click(screen.getByRole("button",{name:"完成"}));
  expect(screen.getByLabelText("出图自动前置 LoRA 触发词")).toBeChecked();
  expect(screen.getAllByText("@k4nz4r1n").length).toBeGreaterThan(0);
  expect(screen.getByText(/当前底模为 Turbo.*画师Kanzarin.*不适合 Turbo/)).toBeVisible();
});
