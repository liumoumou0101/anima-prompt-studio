import {cleanup,fireEvent,render,screen,waitFor} from "@testing-library/react";
import {afterEach,expect,it,vi} from "vitest";
import {LoraLibraryPage} from "./LoraLibraryPage";

afterEach(()=>{cleanup();vi.restoreAllMocks();});
it("shows skipped files and saves a classification without uploading files",async()=>{
  const sha="f".repeat(64);
  const asset={id:sha,sha256:sha,name:"Pencil",family:"unknown",relative_path:"style/Pencil.safetensors",file_name:"remote",size_bytes:100,model_profiles:[],trigger_words:[],weight:1,clip_weight:null,present:true,valid:true,error:""};
  const calls:{url:string;body:Record<string,unknown>|null}[]=[];
  let items:typeof asset[]=[];
  vi.spyOn(globalThis,"fetch").mockImplementation(async(input,options)=>{
    const url=String(input),body=options?.body?JSON.parse(String(options.body)):null;
    calls.push({url,body});
    if(url.endsWith("/scan")){items=[asset];return Response.json({root_path:"loras",items,errors:[{path:"bad.safetensors",error:"文件不完整"}]});}
    if(options?.method==="PUT"){Object.assign(asset,body);return Response.json(asset);}
    return Response.json({root_path:"loras",items});
  });
  render(<LoraLibraryPage profiles={[{id:"turbo",family:"anima",display_name:"ANIMA Turbo",variant:"turbo"}]}/>);
  await screen.findByText(/文件夹尚未收录/);
  fireEvent.click(screen.getByRole("button",{name:"扫描文件"}));
  await screen.findByText(/bad.safetensors/);
  fireEvent.click(screen.getByRole("button",{name:"编辑资料"}));
  fireEvent.change(screen.getByLabelText("模型系列"),{target:{value:"anima"}});
  fireEvent.change(screen.getByLabelText("功能分类"),{target:{value:"style"}});
  fireEvent.change(screen.getByLabelText("一句话用途说明"),{target:{value:"铅笔素描风格"}});
  fireEvent.click(screen.getByLabelText("ANIMA Turbo"));
  fireEvent.change(screen.getByLabelText("触发词（每行一项）"),{target:{value:"ink\nink"}});
  fireEvent.click(screen.getByRole("button",{name:"保存资料"}));
  await waitFor(()=>expect(calls.find(call=>call.url.endsWith(sha))?.body).toMatchObject({family:"anima",category:"style",summary:"铅笔素描风格",model_profiles:["turbo"],trigger_words:["ink"]}));
  expect(calls.some(call=>call.url.includes("/sync"))).toBe(false);
});

it("supports one-click bulk sync of present LoRAs to the connected HTTPS Colab Drive cache",async()=>{
  const sha="e".repeat(64);
  const asset={id:sha,sha256:sha,name:"水叔画风",family:"anima",category:"style",relative_path:"anima/画风/as109.safetensors",file_name:`anima_library/${sha}.safetensors`,size_bytes:100,model_profiles:[],trigger_words:[],weight:0.85,clip_weight:null,present:true,valid:true,error:""};
  const syncPosts:unknown[]=[];
  vi.spyOn(globalThis,"fetch").mockImplementation(async(input,options)=>{
    const url=String(input);
    if(url==="/api/v3/settings/remote-profiles"){
      return Response.json({items:[{id:"colab-1",display_name:"Colab 临时连接",connection_type:"http",http_base_url:"https://demo.trycloudflare.com",enabled:true,is_default:true}]});
    }
    if(url==="/api/v3/loras/environments/colab-1/sync"){
      syncPosts.push(JSON.parse(String(options?.body)));
      return Response.json({id:"sync-1",state:"completed",progress:1,total:1,completed:1,results:[{sha256:sha,installed:true,cached:true,uploaded_bytes:100}]});
    }
    return Response.json({root_path:"loras",items:[asset]});
  });
  render(<LoraLibraryPage/>);
  const btn=await screen.findByRole("button",{name:/一键同步全部 1 项到云盘/});
  fireEvent.click(btn);
  await screen.findByText(/云盘同步完成：共 1 个 LoRA（新上传 1 个，云盘\/环境已有 0 个）/);
  expect(syncPosts).toEqual([{sha256s:[sha]}]);
});

it("supports batch editing category and subcategory across multiple LoRAs",async()=>{
  const s1="1".repeat(64), s2="2".repeat(64);
  const assets=[
    {id:s1,sha256:s1,name:"风格一",family:"anima",category:"style",subcategory:"画师风格",conflict_group:"style_exclusive",relative_path:"a.safetensors",file_name:`anima_library/${s1}.safetensors`,size_bytes:100,model_profiles:[],trigger_words:[],weight:0.8,clip_weight:null,present:true,valid:true,error:""},
    {id:s2,sha256:s2,name:"风格二",family:"anima",category:"style",subcategory:"画师风格",conflict_group:"style_exclusive",relative_path:"b.safetensors",file_name:`anima_library/${s2}.safetensors`,size_bytes:100,model_profiles:[],trigger_words:[],weight:0.8,clip_weight:null,present:true,valid:true,error:""},
  ];
  const batchPosts:unknown[]=[];
  vi.spyOn(globalThis,"fetch").mockImplementation(async(input,options)=>{
    const url=String(input);
    if(url==="/api/v3/loras/batch-update"){
      const body=JSON.parse(String(options?.body));
      batchPosts.push(body);
      return Response.json({updated:2,items:assets.map(a=>({...a,subcategory:body.subcategory}))});
    }
    if(url==="/api/v3/settings/remote-profiles") return Response.json({items:[]});
    return Response.json({root_path:"loras",items:assets});
  });
  render(<LoraLibraryPage/>);
  await screen.findByText("风格一");
  fireEvent.click(screen.getByRole("button",{name:"批量管理"}));
  fireEvent.click(screen.getByRole("button",{name:/全选当前 2 项/}));
  fireEvent.change(screen.getByLabelText("批量修改二级子分组"),{target:{value:"厚涂质感"}});
  fireEvent.click(screen.getByRole("button",{name:"应用分类"}));
  await screen.findByText(/批量操作成功：已更新 2 项 LoRA/);
  expect(batchPosts).toHaveLength(1);
  expect(batchPosts[0]).toMatchObject({subcategory:"厚涂质感"});
  expect([...(batchPosts[0] as {sha256s:string[]}).sha256s].sort()).toEqual([s1,s2].sort());
});
