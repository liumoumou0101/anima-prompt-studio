import {useEffect, useId, useRef, useState} from "react";
import {ImagePreview} from "../components/ImagePreview";
import {apiRequest} from "../lib/api";
import {layerLabels, cleanRequirements} from "../lib/conversation";
import {ReferenceRequirementsEditor} from "./ReferenceRequirementsEditor";
import {ReferenceLocalSync} from "./ReferenceLocalSync";
import {useReferenceCatalog, type ReferenceCollection} from "./useReferenceCatalog";
import type {ConversationRecord, LayerName, RequirementsEdit} from "../lib/conversation";
import "./libraryPages.css";

export type Example = {id: string; title: string; revision: number | null; source_version: string;
  origin?: string; override_revision?: number; analysis_source?: "image" | "prompt";
  requirements_valid: boolean; requirements: RequirementsEdit | null; ingest_state: string;
  notes: {external_prompt: string; user_notes: string; source_url: string};
  provenance?: {positive?: string | null; negative?: string | null; model_profile?: string | null; settings?: Record<string, unknown>; run_id?: string;
    unknown_fields?: string[]; reproducibility?: string;
    reference_metadata?: {checkpoint?: string; artists?: string[]; artist_tag?: string; lora?: string;
      lora_dependency?: string; content_level?: string; style_axis?: string; why?: string; copy_tip?: string}} | null};
const dependencyLabels: Record<string, string> = {none: "已确认无 LoRA", lora: "含 LoRA", unknown: "LoRA 未知"};
const contentLabels: Record<string, string> = {safe: "一般内容", sensitive: "敏感内容", nsfw: "成人内容", explicit: "露骨内容", unknown: "内容未标记"};
export type Role = "style" | "lighting" | "composition" | "whole_scene";
const collectionLabels: Record<ReferenceCollection, string> = {reference: "参考资料", mine: "我的案例"};
const collectionStorageKey = "anima-reference-collection";
function savedCollection(): ReferenceCollection {
  try {return localStorage.getItem(collectionStorageKey) === "mine" ? "mine" : "reference";}
  catch {return "reference";}
}
function exampleCollection(example: Example): ReferenceCollection {
  return example.origin === "official" || example.origin === "research_import" ? "reference" : "mine";
}

export function ReferenceLibrary({record, disabled = false, onPin, onUnpin, standalone = false, exampleId, onStart}: {
  record?: ConversationRecord; disabled?: boolean; standalone?: boolean; exampleId?: string;
  onPin?: (example: Example, role: Role) => Promise<void>; onUnpin?: () => Promise<void>;
  onStart?: (example: Example, mode: "requirements" | "generation" | "prompt", role: Role) => Promise<void>;
}) {
  const [selected, setSelected] = useState<Example | null>(null);
  const [role, setRole] = useState<Role>("style");
  const [query, setQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [collection, setCollection] = useState<ReferenceCollection>(savedCollection);
  const collectionId = useId();
  const collectionTabs = useRef<Partial<Record<ReferenceCollection, HTMLButtonElement | null>>>({});
  const [origin, setOrigin] = useState("");
  const [model, setModel] = useState("");
  const [artist, setArtist] = useState("");
  const [dependency, setDependency] = useState("");
  const [contentLevel, setContentLevel] = useState("");
  const [facets, setFacets] = useState<{models: string[]; artists: string[]}>({models: [], artists: []});
  const [catalogEnabled, setCatalogEnabled] = useState(standalone);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [sendNotes, setSendNotes] = useState(false);
  const [removeConfirm, setRemoveConfirm] = useState(false);
  const [savedRequirements, setSavedRequirements] = useState("null");
  const [savedNotes, setSavedNotes] = useState("");
  const [savedTitle, setSavedTitle] = useState("");
  const [localRefreshPending, setLocalRefreshPending] = useState(false);
  const lock = useRef(false);
  const selectedRef = useRef<Example | null>(null);
  const linkedExampleRequest = useRef<AbortController | null>(null);
  const title = useRef<HTMLInputElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const catalog = useReferenceCatalog<Example>({enabled: catalogEnabled, filters: {
    q: appliedQuery, collection: standalone ? collection : undefined, origin, model, artist, dependency, contentLevel,
  }});
  selectedRef.current = selected;
  const page = catalog.page;
  useEffect(() => {
    if (standalone) {
      try {localStorage.setItem(collectionStorageKey, collection);} catch { /* Storage may be unavailable. */ }
    }
  }, [standalone, collection]);
  useEffect(() => {
    const timer = window.setTimeout(() => setAppliedQuery(query), 300);
    return () => window.clearTimeout(timer);
  }, [query]);
  useEffect(() => {
    if (!standalone || !exampleId) return;
    const controller = new AbortController();
    linkedExampleRequest.current = controller;
    void apiRequest<Example>(`/api/v3/reference-examples/${encodeURIComponent(exampleId)}`, {signal: controller.signal})
      .then(example => {if (!controller.signal.aborted) revealExample(example);})
      .catch(error => {if (!controller.signal.aborted) setMessage((error as Error).message);});
    return () => controller.abort();
  }, [standalone, exampleId]);
  useEffect(() => {
    if (!catalogEnabled || !standalone) return;
    const controller = new AbortController();
    void loadFacets(controller.signal).catch(error => {if (!controller.signal.aborted) setMessage((error as Error).message);});
    return () => controller.abort();
  }, [catalogEnabled, standalone]);
  useEffect(() => {
    if (!catalogEnabled || !page?.next_cursor || catalog.loadingMore || catalog.error || !sentinel.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) void catalog.loadMore();
    }, {root: null, rootMargin: "300px 0px"});
    observer.observe(sentinel.current);
    return () => observer.disconnect();
  }, [catalogEnabled, page?.next_cursor, catalog.loadingMore, catalog.error, catalog.loadMore]);

  async function act(action: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true; setBusy(true); setMessage("");
    try {await action();} catch (error) {setMessage((error as Error).message);}
    finally {lock.current = false; setBusy(false);}
  }
  async function loadFacets(signal?: AbortSignal) {
    const nextFacets = await apiRequest<{models?: string[]; artists?: string[]}>("/api/v3/reference-examples/facets", {signal});
    if (!signal?.aborted) setFacets({models: nextFacets.models || [], artists: nextFacets.artists || []});
  }
  function choose(example: Example) {linkedExampleRequest.current?.abort(); setSelected(example); setSavedTitle(example.title); setSavedRequirements(JSON.stringify(example.requirements)); setSavedNotes(JSON.stringify(example.notes)); setSendNotes(false); setRemoveConfirm(false); setPreviewOpen(false);}
  function revealExample(example: Example) {
    if (standalone) {
      setCollection(exampleCollection(example));
      setQuery(""); setAppliedQuery(""); setOrigin(""); setModel(""); setArtist(""); setDependency(""); setContentLevel("");
    }
    choose(example);
  }
  function switchCollection(next: ReferenceCollection) {
    if (busy || requirementsDirty || notesDirty) return;
    linkedExampleRequest.current?.abort();
    if (next === collection) return;
    setCollection(next); setOrigin(""); setSelected(null); setPreviewOpen(false); setMessage("");
  }
  async function refreshLocalReferences(refreshSelected: boolean) {
    const target = selected;
    const selectedSnapshot = JSON.stringify(target);
    await Promise.all([catalog.refresh(), standalone ? loadFacets() : Promise.resolve()]);
    if (!refreshSelected || !target) return;
    if (selectedRef.current?.id !== target.id || JSON.stringify(selectedRef.current) !== selectedSnapshot) {setLocalRefreshPending(true); return;}
    const refreshed = await apiRequest<Example>(`/api/v3/reference-examples/${encodeURIComponent(target.id)}`);
    if (selectedRef.current?.id === target.id && JSON.stringify(selectedRef.current) === selectedSnapshot) choose(refreshed);
    else setLocalRefreshPending(true);
  }
  async function refreshCatalog() {await catalog.refresh();}
  function applySearch() {
    if (query === appliedQuery) void catalog.refresh();
    else setAppliedQuery(query);
  }
  function clearFilters() {
    const alreadyClear = !query && !appliedQuery && !origin && !model && !artist && !dependency && !contentLevel;
    setQuery(""); setAppliedQuery(""); setOrigin(""); setModel(""); setArtist(""); setDependency(""); setContentLevel("");
    if (alreadyClear) void catalog.refresh();
  }
  const requirementsDirty = Boolean(selected && JSON.stringify(selected.requirements) !== savedRequirements);
  const notesDirty = Boolean(selected && (JSON.stringify(selected.notes) !== savedNotes || selected.title !== savedTitle));
  const hasFilters = Boolean(query || appliedQuery || origin || model || artist || dependency || contentLevel);
  const copied: LayerName[] = role === "whole_scene" ? Object.keys(layerLabels) as LayerName[] : [role];
  if (role === "style" && selected?.requirements) {
    for (const name of ["lighting", "composition"] as const)
      if (selected.requirements.layers[name].include_with_style_pin) copied.push(name);
  }
  const overwritten = copied.filter(name => !record?.draft.requirements?.layers[name].locked);

  const startActions = selected && standalone ? <div className="reference-start-actions"><p>在新会话中继续，当前工作台和未保存草稿会保留。借用要求不携带原图参数；沿用生成条件会保留原任务的模型、参数与工作流快照。</p>
          <button disabled={requirementsDirty || notesDirty || !selected.provenance?.positive} onClick={() => void act(() => onStart!(selected, "prompt", role))}>借用原提示词，新建会话</button>
          {selected.provenance?.positive && <p>原提示词直接写入新会话，无需 AI 分析。使用所选模型的默认参数，不自动安装或启用案例 LoRA；负向未记录时留空。{!selected.provenance.model_profile && "原模型未接入，将从 Aesthetic 1.1 开始，可自行切换模型。"}</p>}
          <button disabled={requirementsDirty || notesDirty || !selected.requirements_valid} onClick={() => void act(() => onStart!(selected, "requirements", role))}>借用要求，新建会话</button>
          <button disabled={requirementsDirty || notesDirty || !selected.provenance?.run_id} onClick={() => void act(() => onStart!(selected, "generation", role))}>沿用生成条件，新建会话</button>
          {!selected.provenance?.run_id && <p>此案例没有原始生成快照，可查看已记录参数并借用创作要求。</p>}
        </div> : null;

  const content = <>
    {standalone && <div className="reference-collection-tabs" role="tablist" aria-label="案例分类">
      {(Object.keys(collectionLabels) as ReferenceCollection[]).map(value => <button type="button" role="tab" key={value}
        id={`${collectionId}-${value}`} aria-controls={`${collectionId}-panel`} aria-selected={collection === value}
        tabIndex={collection === value ? 0 : -1} disabled={busy || requirementsDirty || notesDirty}
        ref={element => {collectionTabs.current[value] = element;}} onClick={() => switchCollection(value)}
        onKeyDown={event => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          const next = event.key === "Home" ? "reference" : event.key === "End" ? "mine" : value === "reference" ? "mine" : "reference";
          switchCollection(next); collectionTabs.current[next]?.focus();
        }}>{collectionLabels[value]}</button>)}
    </div>}
    <div id={standalone ? `${collectionId}-panel` : undefined} role={standalone ? "tabpanel" : undefined}
      aria-labelledby={standalone ? `${collectionId}-${collection}` : undefined}>
    {standalone && <p className="reference-collection-caption">{collection === "reference"
      ? "浏览内置样例与社区参考，借用提示词、风格或构图。"
      : "收集自己生成或上传的图片，保存提示词与笔记，方便再次创作。"}</p>}
    {!page && catalog.loadingFirst && <p className="library-caption" role="status">正在读取参考资料…</p>}
    {standalone && <><div hidden={collection !== "reference"}><ReferenceLocalSync onCompleted={() => {
      if (lock.current || requirementsDirty || notesDirty || query !== appliedQuery || catalog.loadingFirst || catalog.loadingMore) setLocalRefreshPending(true);
      else void refreshLocalReferences(true).catch(error => setMessage((error as Error).message));
    }} /></div>
    {localRefreshPending && <div className="reference-local-refresh"><span>本地案例已更新；当前编辑或筛选仍保留。</span>
      <button type="button" onClick={() => {const refreshSelected = !requirementsDirty && !notesDirty;
        if (refreshSelected) setLocalRefreshPending(false);
        void refreshLocalReferences(refreshSelected).catch(error => {if (refreshSelected) setLocalRefreshPending(true); setMessage((error as Error).message);});}}>刷新案例列表</button></div>}</>}
    <fieldset disabled={busy}>
      <div className="reference-toolbar">
      <div className="reference-search-row"><label>搜索收藏<input value={query} maxLength={200} placeholder="标题、提示词、笔记…" onChange={event => setQuery(event.target.value)} onKeyDown={event => {if (event.key === "Enter") {event.preventDefault(); applySearch();}}} /></label>
        <button type="button" onClick={applySearch}>搜索 / 刷新</button></div>
      {standalone && <div className="reference-filter-row"><label>案例来源<select value={origin} onChange={event => setOrigin(event.target.value)}><option value="">全部来源</option>{collection === "reference"
        ? <><option value="research_import">社区参考资料</option><option value="official">内置样例</option></>
        : <><option value="session_pin">生成记录</option><option value="gallery_keep">画廊图片</option><option value="upload">上传图片</option><option value="grok_dump">导入图片</option></>}</select></label>
        <label>参考模型<select value={model} onChange={event => setModel(event.target.value)}><option value="">全部模型</option>{facets.models.map(value => <option key={value}>{value}</option>)}</select></label>
          <label>参考画师<select value={artist} onChange={event => setArtist(event.target.value)}><option value="">全部画师</option>{facets.artists.map(value => <option key={value} value={value}>@{value}</option>)}</select></label>
          <label>LoRA 依赖<select value={dependency} onChange={event => setDependency(event.target.value)}><option value="">全部依赖</option>{Object.entries(dependencyLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <label>内容标记<select value={contentLevel} onChange={event => setContentLevel(event.target.value)}><option value="">全部内容</option>{Object.entries(contentLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <div className="reference-filter-actions"><button type="button" onClick={clearFilters}>清除筛选</button></div></div>}
      </div>
      <details className="reference-upload"><summary>添加参考图</summary><p className="library-caption">上传自己的参考图片，保留标题后可继续添加提示词与笔记。</p>
      <div className="reference-upload-form"><label>图片标题<input ref={title} maxLength={200} /></label>
        <label>参考图片<input ref={file} type="file" accept="image/png,image/jpeg,image/webp" /></label>
        <button disabled={requirementsDirty || notesDirty} onClick={() => void act(async () => {
          const image = file.current?.files?.[0];
          if (!image || !title.current?.value.trim()) throw new Error("请选择图片并填写标题。");
          if (image.size > 20 * 1024 * 1024) throw new Error("图片不能超过 20 MB。");
          const form = new FormData(); form.append("file", image); form.append("title", title.current.value.trim());
          const example = await apiRequest<Example>("/api/v3/reference-examples", {method: "POST", body: form});
          revealExample(example); await refreshCatalog();
        })}>保存参考图</button></div></details>
      {page && !page.official_pack.ready && (!standalone || collection === "reference") && <div className="reference-install-row">
        <p className="conversation-muted">可安装内置的木刻、炭笔与水彩样例，也可以上传自己的参考图。</p>
        <button onClick={() => void act(async () => {
          await apiRequest("/api/v3/reference-examples/install-bundled", {method: "POST", body: JSON.stringify({})});
          await Promise.all([refreshCatalog(), loadFacets()]); setMessage("内置样例已就绪，可以选择参考并复制风格要求。");
        })}>安装内置样例</button>
      </div>}
      {page && !page.items.length && !catalog.loadingFirst && <div className="reference-catalog-state"><p>{!standalone || hasFilters
        ? "没有符合当前筛选的案例。" : collection === "mine" ? "还没有保存个人案例。可在画廊点击“存入参考案例库”，或在这里添加参考图。" : "暂无参考资料。可扫描本地案例或安装内置样例。"}</p>{!standalone && hasFilters && <button type="button" onClick={clearFilters}>清除筛选</button>}</div>}
      {(requirementsDirty || notesDirty) && <p>当前案例有未保存修改，保存或重新加载后再切换案例。</p>}
      {page && <p className="reference-count" aria-live="polite">已载入 {page.items.length} / {page.total} 条参考{query !== appliedQuery ? " · 正在等待搜索" : ""}</p>}
      <div className={`reference-browser${selected ? " has-detail" : ""}`}><div className="reference-results">
      <div className="reference-cards">{page?.items.map(example => <button className="reference-card" key={example.id} disabled={requirementsDirty || notesDirty} aria-pressed={selected?.id === example.id} onClick={() => choose(example)}>
        <img src={`/api/v3/gallery/reference-examples/${example.id}/thumbnail`} alt={example.title} loading="lazy" />
        <span>{example.title}</span><small>{example.requirements_valid ? "已有要求" : example.provenance?.positive ? "可借用原提示词" : "待分析或编辑"}</small>
        {example.provenance?.reference_metadata && <small>{dependencyLabels[example.provenance.reference_metadata.lora_dependency || "unknown"]} · {contentLabels[example.provenance.reference_metadata.content_level || "unknown"]}</small>}</button>)}</div>
      {page?.next_cursor && !catalog.error && <><div ref={sentinel} className="reference-catalog-sentinel" aria-hidden="true" />
        <button type="button" disabled={catalog.loadingMore} onClick={() => void catalog.loadMore()}>{catalog.loadingMore ? "正在加载更多…" : "加载更多"}</button></>}
      {catalog.loadingMore && <p className="reference-catalog-state" role="status">正在加载更多案例…</p>}
      {catalog.error && <div className="reference-catalog-state" role="alert"><p>{catalog.error.message}</p><button type="button" onClick={() => void catalog.retry()}>{catalog.error.cursorConflict ? "刷新列表" : "重试"}</button></div>}
      {page && page.items.length > 0 && !page.next_cursor && <p className="reference-catalog-state">已显示全部结果。</p>}
      </div>
      {selected && <section className={`reference-detail${standalone ? " library-scroll-panel" : ""}`} aria-label="参考详情">
        <header className="reference-detail-heading"><h2>{selected.title}</h2><button disabled={requirementsDirty || notesDirty} onClick={() => setSelected(null)}>关闭详情</button></header>
        {standalone && <><button className="reference-image-open" onClick={() => setPreviewOpen(true)} aria-label="预览案例原图"><img src={`/api/v3/gallery/reference-examples/${selected.id}/thumbnail?size=640`} alt={selected.title} /></button>
          <p>案例版本：{selected.source_version} · {selected.provenance?.run_id ? "来自生成记录" : "参考素材"}</p>
          {selected.provenance && <details><summary>原图提示词与参数</summary><h3>正向提示词</h3><p>{selected.provenance.positive || "未记录"}</p><h3>负向提示词</h3><p>{selected.provenance.negative == null ? "未记录" : selected.provenance.negative || "空"}</p>
            <button disabled={!selected.provenance.positive} onClick={() => void act(async () => {await navigator.clipboard.writeText(selected.provenance!.positive!); setMessage("原始正向提示词已复制。");})}>复制原始正向提示词</button>
            <button disabled={selected.provenance.negative == null} onClick={() => void act(async () => {await navigator.clipboard.writeText(selected.provenance!.negative!); setMessage("原始负向提示词已复制。");})}>复制原始负向提示词</button>
            <p>模型：{selected.provenance.reference_metadata?.checkpoint || selected.provenance.model_profile || "未记录"}</p><dl>{Object.entries(selected.provenance.settings || {}).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value == null ? "未知" : String(value)}</dd></div>)}</dl>
            {selected.provenance.reference_metadata && <><p>画师：{selected.provenance.reference_metadata.artist_tag || "未记录"}</p>
              <p>{dependencyLabels[selected.provenance.reference_metadata.lora_dependency || "unknown"]}：{selected.provenance.reference_metadata.lora || "无已记录文件"}</p>
              <p>{contentLabels[selected.provenance.reference_metadata.content_level || "unknown"]} · {selected.provenance.reference_metadata.style_axis}</p>
              <p>{selected.provenance.reference_metadata.why}</p><p>原资料说明：{selected.provenance.reference_metadata.copy_tip || "无"}</p>
              <p>已保留来源记录。种子和完整工作流缺失时，参数相似也不能视为精确复现。</p></>}
          </details>}</>}
        {startActions}
        <button onClick={() => void act(async () => choose(await apiRequest<Example>(`/api/v3/reference-examples/${selected.id}`)))}>重新加载此参考（放弃未保存修改）</button>
        <label>收藏标题<input readOnly={selected.origin === "official"} value={selected.title} maxLength={200} onChange={event => setSelected({...selected, title: event.target.value})} /></label>
        <label>我的笔记<textarea value={selected.notes.user_notes} maxLength={20000} onChange={event => setSelected({...selected, notes: {...selected.notes, user_notes: event.target.value}})} /></label>
        <label>来源地址<input value={selected.notes.source_url} maxLength={2000} onChange={event => setSelected({...selected, notes: {...selected.notes, source_url: event.target.value}})} /></label>
        <label>外部提示词<textarea value={selected.notes.external_prompt} maxLength={20000} onChange={event => setSelected({...selected, notes: {...selected.notes, external_prompt: event.target.value}})} /></label>
        <button disabled={requirementsDirty} onClick={() => void act(async () => {const official = selected.origin === "official";
          const saved = await apiRequest<Example>(`/api/v3/reference-examples/${selected.id}${official ? "/notes" : ""}`, {
          method: "PATCH", body: JSON.stringify(official ? {override_revision: selected.override_revision || 0, notes: selected.notes}
            : {revision: selected.revision, title: selected.title, notes: selected.notes})}); choose(saved); await refreshCatalog();})}>{selected.origin === "official" ? "保存我的笔记" : "保存标题与笔记"}</button>
        {selected.origin === "official" ? <button disabled={notesDirty || requirementsDirty} onClick={() => void act(async () => {
          const copied = await apiRequest<Example>(`/api/v3/reference-examples/${selected.id}/copy`, {method: "POST", body: JSON.stringify({source_version: selected.source_version})});
          revealExample(copied); await refreshCatalog();
        })}>复制为我的参考</button> : <>
        <p>优先从原始提示词提取要求，也可以直接手动编辑。请在外部提示词中明确区分正向与负向内容。</p>
        {notesDirty && <p>请先保存标题与笔记，再开始分析。</p>}
        <button disabled={requirementsDirty || notesDirty || !selected.notes.external_prompt.trim()} onClick={() => void act(async () => {
          const saved = await apiRequest<Example & {warnings: string[]}>(`/api/v3/reference-examples/${selected.id}/ingest`, {
            method: "POST", body: JSON.stringify({revision: selected.revision, source: "prompt"})});
          choose(saved); await refreshCatalog(); setMessage(saved.warnings.join("；") || "提示词已提取，请核对要求。");
        })}>从提示词提取要求（不发送图片）</button>
        <details><summary>辅助：读图建议</summary>
        <p>读图结果仅供参考，可能误判动作、材质或风格。分析会更新未锁定的参考要求，请核对和修正后再钉选。</p>
        <label><input type="checkbox" checked={sendNotes} onChange={event => setSendNotes(event.target.checked)} />分析时发送已保存的外部提示词</label>
        <button disabled={requirementsDirty || notesDirty} onClick={() => void act(async () => {const saved = await apiRequest<Example & {warnings: string[]}>(`/api/v3/reference-examples/${selected.id}/ingest`, {
          method: "POST", body: JSON.stringify({revision: selected.revision, use_external_prompt_notes: sendNotes})}); choose(saved); await refreshCatalog(); setMessage(["读图建议已生成，仅供参考，请核对和修正后再钉选。", ...saved.warnings].join("；"));})}>分析图片（调用当前视觉模型）</button></details></>}
        {selected.analysis_source && <p>{selected.analysis_source === "prompt" ? "上次分析来源：提示词文字，未核对图片。" : "上次分析来源：图片。"}</p>}
        {selected.requirements && <dl>{(Object.keys(layerLabels) as LayerName[]).map(name => <div key={name}><dt>{layerLabels[name]}</dt><dd>{name === "exclusions"
          ? selected.requirements!.layers.exclusions.global.join("、") || "无全局排除"
          : selected.requirements!.layers[name].text || "未填写"}</dd></div>)}</dl>}
        {selected.origin !== "official" && <><ReferenceRequirementsEditor value={selected.requirements} onChange={value => setSelected({...selected,requirements:value})} />
          {requirementsDirty && <p>参考要求尚未保存；保存后才能分析或钉选。</p>}
          <button disabled={!requirementsDirty || !selected.requirements} onClick={() => void act(async () => {
            const saved = await apiRequest<Example>(`/api/v3/reference-examples/${selected.id}`, {method:"PATCH",body:JSON.stringify({
              revision:selected.revision,title:selected.title,notes:selected.notes,requirements_edit:cleanRequirements({layers:selected.requirements!.layers,loras:selected.requirements!.loras})})});
            choose(saved); await refreshCatalog();
          })}>保存参考要求</button></>}
        <label>复制用途<select value={role} onChange={event => setRole(event.target.value as Role)}><option value="style">风格</option><option value="lighting">光影</option><option value="composition">构图</option><option value="whole_scene">完整场景</option></select></label>
        {!standalone && <p>将覆盖：{overwritten.map(name => layerLabels[name]).join("、") || "无（所选层均已锁定）"}。已锁层保持原样。</p>}
        <p>{standalone ? "借用要求时携带的 LoRA：" : "将替换当前全部 LoRA 为："}{selected.requirements?.loras.filter(item => item.required).map(item => `${item.file_name} (${item.weight})`).join("、") || "无 LoRA"}。</p>
        {disabled && <p>请先处理未提交的输入或工作台冲突，再钉选参考。</p>}
        {!standalone && <button disabled={disabled || requirementsDirty || notesDirty || !selected.requirements_valid} onClick={() => void act(() => onPin!(selected, role))}>复制并钉选</button>}
        {selected.origin !== "official" && <><label><input type="checkbox" checked={removeConfirm} onChange={event => setRemoveConfirm(event.target.checked)} />移除此收藏</label>
        <button disabled={!removeConfirm} onClick={() => void act(async () => {await apiRequest<void>(`/api/v3/reference-examples/${selected.id}`, {method: "DELETE", body: JSON.stringify({revision: selected.revision})}); setSelected(null); await refreshCatalog();})}>确认移除收藏</button></>}
      </section>}</div>
      {record?.draft.reference_pin && <button disabled={disabled} onClick={() => void act(onUnpin!)}>解除当前来源（保留已复制要求）</button>}
    </fieldset>
    {message && <p role="status">{message}</p>}
    {previewOpen && selected && <ImagePreview index={0} onClose={() => setPreviewOpen(false)} images={[{src: `/api/v3/gallery/reference-examples/${selected.id}/content`, alt: selected.title, positive: selected.provenance?.positive || undefined, negative: selected.provenance?.negative ?? undefined, parameters: selected.provenance?.settings}]} />}
    </div>
  </>;
  return standalone ? <section className="reference-library library-reference reference-library-page">{content}</section> : <details className="reference-library library-reference" onToggle={event => {if (event.currentTarget.open) setCatalogEnabled(true);}}><summary>参考收藏 · 上传、分析与钉选</summary>{content}</details>;
}
