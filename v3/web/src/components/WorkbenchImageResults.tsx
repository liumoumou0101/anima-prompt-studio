import {useCallback, useEffect, useRef, useState} from "react";
import {ArrowsOutSimple, CaretLeft, CaretRight, Copy, PushPin, Table, X} from "@phosphor-icons/react";
import type {ConversationRecord, LocalConversation} from "../lib/conversation";
import type {GalleryAsset, GenerationRunRecord} from "../lib/types";
import {canRestoreRun, canUseRunPrompt, runSeedNote, runVersion, useWorkbenchArtifacts, useWorkbenchVersions, versionIntent, type WorkbenchHistoryVersion} from "../lib/workbenchHistory";
import {clearComparisonBaseline, readComparisonBaseline, saveComparisonBaseline, type ComparisonBaseline} from "../lib/comparisonBaseline";
import {loadGallery} from "../lib/galleryStore";
import {comparisonValues} from "./GenerationComparison";
import {ImagePreview, type PreviewImage} from "./ImagePreview";
import {GallerySourcePreview} from "./GallerySourcePreview";
import {RunInputDetails} from "./WorkbenchHistory";
import {copyImageFileToClipboard} from "../lib/copyImage";
import "./workbenchResults.css";

const ACTIVE_RUN_STATES = new Set(["draft", "connecting", "preparing", "queued", "starting", "running", "downloading"]);

export interface WorkbenchImageResultsProps {
  record: ConversationRecord; local: LocalConversation; runs: GenerationRunRecord[]; run: GenerationRunRecord | null;
  disabled?: boolean; onSelectRun(run: GenerationRunRecord): void;
  onContinueRun?(run: GenerationRunRecord): void;
  onRestoreRun(run: GenerationRunRecord, onlyPrompt: boolean, version?: WorkbenchHistoryVersion): void;
  onReuseSettings?(run: GenerationRunRecord, asset: GalleryAsset | undefined): void;
  hasMoreRuns?: boolean;
  onLoadMoreRuns?(): void;
}

function batchLabel(run: GenerationRunRecord, versions: WorkbenchHistoryVersion[]) {
  return `${versionIntent(runVersion(run, versions))} · ${new Date(run.created_at).toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"})} · ${run.artifact_count} 张`;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return true;
  const role = target.getAttribute("role");
  if (role && ["slider", "spinbutton", "textbox", "combobox", "searchbox", "tab", "radiogroup", "radio"].includes(role)) return true;
  if (target.closest("dialog[open]")) return true;
  return false;
}

export function WorkbenchImageResults({record, local, runs, run, onSelectRun, onRestoreRun, onContinueRun, onReuseSettings, hasMoreRuns, onLoadMoreRuns, disabled}: WorkbenchImageResultsProps) {
  const selectedRun = run || runs[0] || null;
  const versions = useWorkbenchVersions(record);
  const choices = selectedRun && !runs.some(item => item.id === selectedRun.id) ? [selectedRun, ...runs] : runs;
  const [selectedImages, setSelectedImages] = useState<Record<string, string>>({});
  const [compare, setCompare] = useState(false), [baselineId, setBaselineId] = useState("");
  const [baselineImages, setBaselineImages] = useState<Record<string, string>>({});
  const [pinnedBaseline, setPinnedBaseline] = useState<ComparisonBaseline | null>(null);
  const [pinNotice, setPinNotice] = useState("");
  const [showCompareTable, setShowCompareTable] = useState(false);
  const [showInput, setShowInput] = useState(false);
  const [previewState, setPreviewState] = useState<{source: "current" | "baseline"} | null>(null);
  const [galleryAssets, setGalleryAssets] = useState<GalleryAsset[]>([]);
  const [copying, setCopying] = useState(false);
  const [copyResult, setCopyResult] = useState<{key: string; error?: string} | null>(null);
  const copyInFlight = useRef(false);
  const rootRef = useRef<HTMLElement>(null);
  const pictures = useWorkbenchArtifacts(selectedRun);
  const effectiveBaselineId = pinnedBaseline?.runId || baselineId;
  const baselineRun = compare
    ? choices.find(item => item.id === effectiveBaselineId) || choices.find(item => item.id !== selectedRun?.id) || selectedRun
    : null;
  const baseline = useWorkbenchArtifacts(baselineRun);

  useEffect(() => {
    const saved = readComparisonBaseline(record.id);
    setCompare(false);
    setPinnedBaseline(saved.value);
    setBaselineId(saved.value?.runId || "");
    setBaselineImages(saved.value ? {[saved.value.runId]: saved.value.artifactId} : {});
    setPinNotice(saved.warning || "");
    setShowCompareTable(false);
    setSelectedImages({});
    setPreviewState(null);
  }, [record.id]);

  useEffect(() => {setPreviewState(null);}, [selectedRun?.id]);

  useEffect(() => {
    if (!showInput && !showCompareTable) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setShowInput(false);
        setShowCompareTable(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showInput, showCompareTable]);

  useEffect(() => {
    if (!previewState && !compare) return;
    let canceled = false;
    void loadGallery().then(result => {
      if (!canceled) setGalleryAssets(result.items);
    }).catch(() => undefined);
    return () => {canceled = true;};
  }, [Boolean(previewState), compare, selectedRun?.id, baselineRun?.id]);

  const selectedId = selectedRun ? selectedImages[selectedRun.id] : "";
  const image = pictures.items.find(item => item.id === selectedId) || pictures.items[0];
  const selectedIndex = image ? pictures.items.indexOf(image) : -1;
  const runIndex = selectedRun ? choices.findIndex(item => item.id === selectedRun.id) : -1;
  const canPrev = selectedIndex > 0 || runIndex > 0;
  const canNext = (selectedIndex >= 0 && selectedIndex < pictures.items.length - 1) || (runIndex >= 0 && runIndex < choices.length - 1);

  const goPrev = useCallback(() => {
    if (!selectedRun) return;
    if (selectedIndex > 0) {
      const prevImage = pictures.items[selectedIndex - 1];
      if (prevImage) setSelectedImages(previous => ({...previous, [selectedRun.id]: prevImage.id}));
    } else if (runIndex > 0) {
      onSelectRun(choices[runIndex - 1]);
    }
  }, [selectedRun, selectedIndex, pictures.items, runIndex, choices, onSelectRun]);

  const goNext = useCallback(() => {
    if (!selectedRun) return;
    if (selectedIndex >= 0 && selectedIndex < pictures.items.length - 1) {
      const nextImage = pictures.items[selectedIndex + 1];
      if (nextImage) setSelectedImages(previous => ({...previous, [selectedRun.id]: nextImage.id}));
    } else if (runIndex >= 0 && runIndex < choices.length - 1) {
      onSelectRun(choices[runIndex + 1]);
    }
  }, [selectedRun, selectedIndex, pictures.items, runIndex, choices, onSelectRun]);

  useEffect(() => {
    if (!selectedRun || previewState || (!canPrev && !canNext)) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      if (isEditableElement(event.target) || isEditableElement(document.activeElement)) return;
      const root = rootRef.current;
      if (!root || root.closest("[hidden]")) return;
      if (typeof window.getComputedStyle === "function") {
        const editorOrInspector = root.closest(".conversation-studio__inspector");
        if (editorOrInspector && window.getComputedStyle(editorOrInspector).display === "none") return;
      }
      if (event.key === "ArrowLeft" && canPrev) {
        event.preventDefault();
        goPrev();
      } else if (event.key === "ArrowRight" && canNext) {
        event.preventDefault();
        goNext();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedRun, previewState, canPrev, canNext, goPrev, goNext]);

  const imageKey = `${record.id}:${selectedRun?.id}:${image?.id}:${image?.content_url}`;
  const currentCopyResult = copyResult?.key === imageKey ? copyResult : null;
  async function copyOriginal() {
    if (!image?.content_url || !image.path || copyInFlight.current) return;
    copyInFlight.current = true; setCopying(true); setCopyResult(null);
    try {
      await copyImageFileToClipboard(image.path);
      setCopyResult({key: imageKey});
    } catch (error) {
      setCopyResult({key: imageKey, error: error instanceof Error ? error.message : "复制失败，请重试。"});
    } finally {copyInFlight.current = false; setCopying(false);}
  }

  const baselineSelectedId = baselineRun ? (pinnedBaseline?.runId === baselineRun.id ? pinnedBaseline.artifactId : baselineImages[baselineRun.id]) : "";
  const baselineImage = baseline.items.find(item => item.id === baselineSelectedId) || baseline.items[0];
  const baselineIndex = baselineImage ? baseline.items.indexOf(baselineImage) : -1;
  const isCurrentBaselinePinned = Boolean(pinnedBaseline && baselineRun && baselineImage && pinnedBaseline.runId === baselineRun.id && pinnedBaseline.artifactId === baselineImage.id);

  function togglePinBaseline() {
    if (isCurrentBaselinePinned) {
      setPinnedBaseline(null);
      setPinNotice(clearComparisonBaseline(record.id));
    } else if (baselineRun && baselineImage) {
      setPinnedBaseline({version: 1, workspaceId: record.id, runId: baselineRun.id, artifactId: baselineImage.id});
      setBaselineId(baselineRun.id);
      setBaselineImages(previous => ({...previous, [baselineRun.id]: baselineImage.id}));
      setPinNotice(saveComparisonBaseline(record.id, baselineRun.id, baselineImage.id));
    }
  }

  const activeBackgroundRun = runs.find(item => ACTIVE_RUN_STATES.has(item.state) && item.id !== selectedRun?.id);
  const matchingPrompt = selectedRun?.source && local.positive === selectedRun.source.positive_prompt && local.negative === selectedRun.source.negative_prompt;

  if (!selectedRun && record.draft.gallery_source) return <GallerySourcePreview
    key={`${record.id}:${record.draft.gallery_source.path}`} source={record.draft.gallery_source} />;
  if (!selectedRun) return <section ref={rootRef} className="workbench-image-results workbench-image-empty" aria-label="图片预览"><div><h2>图片会出现在这里</h2>
    <p>写下画面或修改意见，更新提示词后即可生成。</p></div></section>;

  const version = runVersion(selectedRun, versions.items);
  const baselineVersion = baselineRun ? runVersion(baselineRun, versions.items) : undefined;
  const currentAsset = image?.path ? galleryAssets.find(asset => asset.path === image.path && asset.batch_id === selectedRun.id) || galleryAssets.find(asset => asset.path === image.path) : undefined;
  const baselineAsset = baselineImage?.path && baselineRun ? galleryAssets.find(asset => asset.path === baselineImage.path && asset.batch_id === baselineRun.id) || galleryAssets.find(asset => asset.path === baselineImage.path) : undefined;
  const compareBefore = compare && baselineRun && baselineImage ? comparisonValues({run: baselineRun, asset: baselineAsset}) : null;
  const compareAfter = compare && selectedRun && image ? comparisonValues({run: selectedRun, asset: currentAsset}) : null;

  function buildSlides(targetRun: GenerationRunRecord, items: typeof pictures.items, targetVersion?: WorkbenchHistoryVersion): PreviewImage[] {
    return items.map((item, index) => {
      const asset = item.path ? galleryAssets.find(entry => entry.path === item.path && entry.batch_id === targetRun.id) || galleryAssets.find(entry => entry.path === item.path) : undefined;
      const recordedSeed = asset?.generation_params?.seed;
      return {
        src: item.content_url || item.thumbnail_url!,
        path: item.path,
        alt: `${versionIntent(targetVersion)} · 第 ${index + 1} 张`,
        width: asset?.width || undefined,
        height: asset?.height || undefined,
        positive: targetRun.source?.positive_prompt,
        negative: targetRun.source?.negative_prompt,
        parameters: {
          模型: targetRun.source?.model_profile || asset?.model_profile,
          工作流: targetRun.workflow_profile_id,
          ...targetRun.source?.settings,
          ...(recordedSeed !== undefined ? {单图记录种子: recordedSeed} : {}),
        },
      };
    });
  }

  return <section ref={rootRef} className="workbench-image-results" aria-label="图片预览">
    <header className="workbench-result-heading">
      <div className="workbench-result-heading__primary">
        <h2>图片预览</h2>
        {choices.length > 1 ? (
          <label className="workbench-batch-select">
            <span className="conversation-sr-only">查看生成批次</span>
            <select aria-label="查看生成批次" value={selectedRun.id} onChange={event => {
              const next = choices.find(item => item.id === event.target.value); if (next) onSelectRun(next);
            }}>{choices.map(item => <option key={item.id} value={item.id}>{batchLabel(item, versions.items)}</option>)}</select>
          </label>
        ) : (
          <p title={versionIntent(version)}>{versionIntent(version)}</p>
        )}
      </div>
      <div className="workbench-result-heading__tools">
        <button type="button" className={`workbench-copy-original${currentCopyResult && !currentCopyResult.error ? " is-copied" : ""}`} disabled={copying || !image?.content_url || !image?.path}
          title={image?.content_url && image.path ? "复制当前原图文件，可粘贴到文件夹或图片应用" : "暂无可复制的原图文件"}
          onClick={() => void copyOriginal()}><Copy size={15} aria-hidden="true" />{copying ? "复制中…" : "复制原图"}</button>
        <button type="button" aria-pressed={compare} onClick={() => setCompare(value => !value)} disabled={!pictures.items.length}>
          {compare ? "结束对比" : pinnedBaseline ? "对比图片 · 已固定基准" : "对比图片"}
        </button>
      </div>
    </header>
    {activeBackgroundRun && (
      <div className="workbench-active-banner" role="status">
        <span>新任务进行中：{activeBackgroundRun.status_message || "正在生成…"}</span>
        <progress max={1} value={activeBackgroundRun.progress} aria-label="后台生图进度" />
        <button type="button" onClick={() => onSelectRun(activeBackgroundRun)}>查看进度</button>
      </div>
    )}
    {currentCopyResult && <p className="workbench-copy-feedback" role={currentCopyResult.error ? "alert" : "status"}>
      {currentCopyResult.error || "已复制原图文件，可粘贴到文件夹。"}</p>}
    {compare && <div className="workbench-compare-controls">
      <label>对比批次<select aria-label="对比批次" value={baselineRun?.id || ""} onChange={event => {
        setPinnedBaseline(null);
        setBaselineId(event.target.value);
      }}>
        {choices.map(item => <option key={item.id} value={item.id}>{batchLabel(item, versions.items)}</option>)}</select></label>
      <label>对比图片<select aria-label="对比图片" value={baselineImage?.id || ""} disabled={!baseline.items.length} onChange={event => {
        if (baselineRun) {
          setPinnedBaseline(null);
          setBaselineImages(previous => ({...previous, [baselineRun.id]: event.target.value}));
        }
      }}>{baseline.items.map((item, index) => <option key={item.id} value={item.id}>第 {index + 1} 张</option>)}</select></label>
      <div className="workbench-compare-actions">
        <button type="button" aria-pressed={isCurrentBaselinePinned} disabled={disabled || !baselineRun || !baselineImage}
          title="固定基准后，切换其他批次或刷新页面仍会保留此基准图" onClick={togglePinBaseline}>
          <PushPin size={14} aria-hidden="true" />{isCurrentBaselinePinned ? "取消固定" : "固定基准"}
        </button>
        <button type="button" aria-pressed={showCompareTable} disabled={!compareBefore || !compareAfter}
          onClick={() => setShowCompareTable(value => !value)}>
          <Table size={14} aria-hidden="true" />{showCompareTable ? "收起参数差异" : "参数差异"}
        </button>
      </div>
    </div>}
    {compare && pinNotice && <p className="workbench-results-note" role="status">{pinNotice}</p>}
    <div className={`workbench-image-stage${compare ? " is-comparing" : ""}`}>
      {compare && <figure className="workbench-image-frame">
        {baselineImage ? (
          <button type="button" className="workbench-image-open" aria-label="放大查看对比图片" title="点击全屏放大查看对比图" onClick={() => setPreviewState({source: "baseline"})}>
            <img src={baselineImage.content_url || baselineImage.thumbnail_url!} alt={`对比图片：第 ${baselineIndex + 1} 张`} />
            <span className="workbench-image-zoom-hint" aria-hidden="true"><ArrowsOutSimple size={14} /></span>
          </button>
        ) : <p>{baseline.loading ? "正在读取对比图片…" : "此批次暂无可用图片"}</p>}
        <figcaption>{isCurrentBaselinePinned ? "固定基准" : "对比"} · {baselineRun ? batchLabel(baselineRun, versions.items) : ""}</figcaption>
        {baseline.error && <p role="alert">{baseline.error} <button onClick={baseline.retry}>重新读取对比图片</button></p>}
      </figure>}
      <figure className="workbench-image-frame">
        {(canPrev || canNext) && (
          <button type="button" className="workbench-image-nav workbench-image-nav--prev" aria-label="上一张图片" title="上一张图片（← 方向键）" disabled={!canPrev} onClick={goPrev}>
            <CaretLeft size={18} weight="bold" aria-hidden="true" />
          </button>
        )}
        {image ? <button type="button" className="workbench-image-open" aria-label="放大查看当前图片" title="点击全屏放大查看" onClick={() => setPreviewState({source: "current"})}>
          <img key={image.id} className="workbench-stage-img" src={image.content_url || image.thumbnail_url!} alt={`当前图片：第 ${selectedIndex + 1} 张`} />
          <span className="workbench-image-zoom-hint" aria-hidden="true"><ArrowsOutSimple size={14} /></span>
        </button>
        : <div className="workbench-image-placeholder"><p>{pictures.loading ? "正在读取图片…" : selectedRun.state === "completed" ? "此批次没有可用图片" : selectedRun.status_message}</p>
          {!["completed", "failed", "canceled", "remote_missing"].includes(selectedRun.state) && <progress max={1} value={selectedRun.progress} aria-label="生图进度" />}</div>}
        {(canPrev || canNext) && (
          <button type="button" className="workbench-image-nav workbench-image-nav--next" aria-label="下一张图片" title="下一张图片（→ 方向键）" disabled={!canNext} onClick={goNext}>
            <CaretRight size={18} weight="bold" aria-hidden="true" />
          </button>
        )}
        <figcaption>
          第 {selectedIndex + 1 || "—"} / {pictures.items.length} 张
          {choices.length > 1 ? ` · 批次 ${runIndex + 1}/${choices.length}` : ""}
          {(canPrev || canNext) ? " · ←/→ 切换" : ""}
        </figcaption>
      </figure>
    </div>
    {pictures.error && <p role="alert">{pictures.error} <button onClick={pictures.retry}>重新读取图片</button></p>}
    {pictures.items.length > 1 && <div className="workbench-image-filmstrip" aria-label="本批次图片">{pictures.items.map((item, index) => <button key={item.id} aria-pressed={image?.id === item.id}
      aria-label={`查看第 ${index + 1} 张图片`} onClick={() => setSelectedImages(previous => ({...previous, [selectedRun.id]: item.id}))}>
      <img src={item.thumbnail_url || item.content_url!} alt={`缩略图 ${index + 1}`} loading="lazy" /><span>{index + 1}</span></button>)}</div>}
    {compare && showCompareTable && compareBefore && compareAfter && baselineRun && (
      <div className="studio-modal-backdrop" onClick={event => {if (event.target === event.currentTarget) setShowCompareTable(false);}}>
        <section className="studio-wide-modal workbench-detail-modal" role="dialog" aria-modal="true" aria-label="参数差异对比">
          <header className="studio-wide-modal__header">
            <h3>参数差异对比</h3>
            <button type="button" aria-label="关闭参数差异对比" onClick={() => setShowCompareTable(false)}><X size={18} aria-hidden="true" />关闭</button>
          </header>
          <div className="studio-wide-modal__body">
            <div className="generation-comparison-table">
              <table aria-label="生成参数对比">
                <thead><tr><th scope="col">参数</th><th scope="col">{isCurrentBaselinePinned ? "固定基准" : "对比图"}</th><th scope="col">当前图片</th><th scope="col">差异</th></tr></thead>
                <tbody>{Object.keys(compareBefore).map(label => {
                  const left = compareBefore[label], right = compareAfter[label];
                  const status = left.key === null || right.key === null ? "未知" : left.key === right.key ? "记录一致" : "不同";
                  return <tr key={label} data-difference={status}><th scope="row">{label}</th><td>{left.text}{left.source && <small>{left.source}</small>}</td>
                    <td>{right.text}{right.source && <small>{right.source}</small>}</td><td>{status}</td></tr>;
                })}</tbody>
              </table>
            </div>
          </div>
          {onReuseSettings && <footer className="studio-wide-modal__footer">
            <button type="button" disabled={disabled} onClick={() => {onReuseSettings(baselineRun, baselineAsset); setShowCompareTable(false);}}>沿用基准图片的记录参数</button>
            <button type="button" onClick={() => setShowCompareTable(false)}>关闭</button>
          </footer>}
        </section>
      </div>
    )}
    <div className="workbench-result-footer">
      <div className="workbench-result-actions">
        <button disabled={disabled || !canRestoreRun(selectedRun)} onClick={() => onRestoreRun(selectedRun, false, version)}>从这张继续</button>
        <button disabled={disabled || !canUseRunPrompt(selectedRun)} onClick={() => onRestoreRun(selectedRun, true, version)}>只用提示词</button>
        <button aria-expanded={showInput} onClick={() => setShowInput(value => !value)}>{showInput ? "收起实际输入" : "查看实际输入"}</button>
      </div>
      <div className="workbench-result-meta">
        <span className={`workbench-prompt-badge${matchingPrompt ? " is-match" : ""}`} title={runSeedNote(selectedRun)}>
          {selectedRun.source ? (matchingPrompt ? "提示词一致" : "提示词已变更") : "无提示词记录"}
        </span>
        {!canRestoreRun(selectedRun) && <span className="workbench-results-note">生成设置记录不完整</span>}
        {(onContinueRun || hasMoreRuns) && (
          <details className="workbench-more-ops">
            <summary>更多图片操作</summary>
            <div className="workbench-more-ops__menu">
              {onContinueRun && <button type="button" disabled={disabled} onClick={() => onContinueRun(selectedRun)}>沿用本次条件，新建会话</button>}
              {hasMoreRuns && onLoadMoreRuns && <button type="button" onClick={onLoadMoreRuns}>加载更早图片</button>}
            </div>
          </details>
        )}
      </div>
    </div>
    {showInput && (
      <div className="studio-modal-backdrop" onClick={event => {if (event.target === event.currentTarget) setShowInput(false);}}>
        <section className="studio-wide-modal workbench-detail-modal" role="dialog" aria-modal="true" aria-label="实际提交输入">
          <header className="studio-wide-modal__header">
            <h3>实际提交输入</h3>
            <button type="button" aria-label="关闭实际提交输入" onClick={() => setShowInput(false)}><X size={18} aria-hidden="true" />关闭</button>
          </header>
          <div className="studio-wide-modal__body workbench-actual-input-modal">
            <RunInputDetails run={selectedRun} />
            {compare && baselineRun && <section className="workbench-baseline-input"><h4>对比图片的实际输入</h4><RunInputDetails run={baselineRun} /></section>}
          </div>
          <footer className="studio-wide-modal__footer">
            <button type="button" onClick={() => setShowInput(false)}>关闭</button>
          </footer>
        </section>
      </div>
    )}
    {previewState?.source === "current" && <ImagePreview index={selectedIndex} onClose={() => setPreviewState(null)}
      images={buildSlides(selectedRun, pictures.items, version)} />}
    {previewState?.source === "baseline" && baselineRun && <ImagePreview index={Math.max(0, baselineIndex)} onClose={() => setPreviewState(null)}
      images={buildSlides(baselineRun, baseline.items, baselineVersion)} />}
  </section>;
}
