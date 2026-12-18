import { useEffect, useState } from "react";
import {
  CaretLeft,
  CaretRight,
  DownloadSimple,
  Eye,
  EyeSlash,
  ImageSquare,
  Plus,
  Sparkle,
} from "@phosphor-icons/react";
import {
  buildStandaloneStoryboardHtml,
  resolveSceneImages,
  type NovelScene,
  type RunPreviewInfo,
} from "../lib/novelTypes";

export type ReaderLayout = "strip" | "theater" | "grid";

export interface NovelStoryboardReaderProps {
  projectTitle: string;
  scenes: NovelScene[];
  runPreviews: Record<string, RunPreviewInfo>;
  canGenerate: boolean;
  sceneBusyId: string | null;
  onOpenLightbox: (scene: NovelScene, imageUrl?: string) => void;
  onGenerateScene: (scene: NovelScene) => void;
  onInsertAfter: (scene: NovelScene) => void;
  onExploreScene: (scene: NovelScene) => void;
  onSelectImage: (scene: NovelScene, imageUrl: string) => void;
}

export function NovelStoryboardReader({
  projectTitle,
  scenes,
  runPreviews,
  canGenerate,
  sceneBusyId,
  onOpenLightbox,
  onGenerateScene,
  onInsertAfter,
  onExploreScene,
  onSelectImage,
}: NovelStoryboardReaderProps) {
  const [layout, setLayout] = useState<ReaderLayout>("strip");
  const [showCaptions, setShowCaptions] = useState(true);
  const [onlyWithImages, setOnlyWithImages] = useState(false);
  const [theaterIndex, setTheaterIndex] = useState(0);

  const displayedScenes = onlyWithImages
    ? scenes.filter((s) => resolveSceneImages(s, runPreviews).primary !== null)
    : scenes;

  const clampedIndex = displayedScenes.length
    ? Math.max(0, Math.min(theaterIndex, displayedScenes.length - 1))
    : 0;

  useEffect(() => {
    if (layout !== "theater" || displayedScenes.length <= 1) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        setTheaterIndex((prev) => Math.max(0, prev - 1));
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        setTheaterIndex((prev) => Math.min(displayedScenes.length - 1, prev + 1));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [layout, displayedScenes.length]);

  function handleExportHtml() {
    const html = buildStandaloneStoryboardHtml(projectTitle, displayedScenes, runPreviews, showCaptions);
    const blob = new Blob([html], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${projectTitle || "storyboard"}-连环画分镜.html`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function renderFrame(scene: NovelScene, idx: number, isTheater = false) {
    const { all, primary, activeRuns } = resolveSceneImages(scene, runPreviews);
    const caption = (scene.caption_zh || scene.source_excerpt || "").trim();
    const isBusy = sceneBusyId === scene.id;

    return (
      <figure
        key={scene.id}
        className={`novel-reader-frame${isTheater ? " is-theater" : ""}${!showCaptions ? " is-pure" : ""}`}
      >
        {showCaptions && (
          <div className="novel-reader-frame__head">
            <span className="novel-reader-frame__num">#{idx + 1}</span>
            {scene.shot_type && <span className="novel-badge">{scene.shot_type}</span>}
            <strong className="novel-reader-frame__title">{scene.title}</strong>
            <span className="novel-reader-frame__chapter">{scene.chapter_title}</span>
          </div>
        )}

        <div className="novel-reader-frame__media">
          {primary ? (
            <button
              type="button"
              className="novel-reader-frame__img-btn"
              onClick={() => onOpenLightbox(scene, primary.contentUrl)}
              title="点击放大看原图"
            >
              <img src={primary.contentUrl} alt={scene.title} loading="lazy" />
            </button>
          ) : (
            <div className="novel-reader-frame__placeholder">
              <p>{scene.visual_description_zh}</p>
              {activeRuns > 0 ? (
                <span className="novel-badge novel-badge--running">正在出图 ({activeRuns})…</span>
              ) : (
                <button
                  type="button"
                  className="novel-btn novel-btn--primary novel-btn--sm"
                  disabled={!canGenerate || isBusy}
                  onClick={() => onGenerateScene(scene)}
                >
                  <ImageSquare size={14} /> {isBusy ? "提交中…" : "立即绘制这格"}
                </button>
              )}
            </div>
          )}
        </div>

        {showCaptions && (caption || scene.continuity_note) && (
          <figcaption className="novel-reader-frame__caption">
            {caption && <p>{caption}</p>}
            {scene.continuity_note && <small>衔接：{scene.continuity_note}</small>}
          </figcaption>
        )}

        {showCaptions && (
          <div className="novel-reader-frame__foot">
            <div className="novel-reader-frame__takes">
              {all.length > 1 && (
                <>
                  <span>定稿切换：</span>
                  {all.map((img, i) => (
                    <button
                      key={`${img.runId}-${img.artifactId}-${i}`}
                      type="button"
                      className={`novel-pill${primary?.contentUrl === img.contentUrl ? " is-active" : ""}`}
                      onClick={() => onSelectImage(scene, img.contentUrl)}
                    >
                      图{i + 1}
                    </button>
                  ))}
                </>
              )}
            </div>
            <div className="novel-actions">
              <button
                type="button"
                className="novel-btn novel-btn--sm"
                disabled={!canGenerate || isBusy}
                onClick={() => onGenerateScene(scene)}
              >
                <ImageSquare size={13} /> {primary ? "重画这格" : "画这格"}
              </button>
              <button
                type="button"
                className="novel-btn novel-btn--sm"
                disabled={isBusy}
                onClick={() => onExploreScene(scene)}
              >
                <Sparkle size={13} /> 多方向探索
              </button>
              <button
                type="button"
                className="novel-btn novel-btn--sm"
                disabled={isBusy}
                onClick={() => onInsertAfter(scene)}
              >
                <Plus size={13} /> 后插过渡格
              </button>
            </div>
          </div>
        )}
      </figure>
    );
  }

  return (
    <section className="novel-reader">
      <div className="novel-toolbar novel-reader__toolbar">
        <div className="novel-filter-pills" role="group" aria-label="阅读布局切换">
          <button
            type="button"
            className={`novel-pill${layout === "strip" ? " is-active" : ""}`}
            onClick={() => setLayout("strip")}
          >
            条漫竖滑
          </button>
          <button
            type="button"
            className={`novel-pill${layout === "theater" ? " is-active" : ""}`}
            onClick={() => setLayout("theater")}
          >
            剧场横翻
          </button>
          <button
            type="button"
            className={`novel-pill${layout === "grid" ? " is-active" : ""}`}
            onClick={() => setLayout("grid")}
          >
            分格画板
          </button>
        </div>

        <div className="novel-actions">
          <button
            type="button"
            className={`novel-btn novel-btn--sm${!showCaptions ? " novel-btn--primary" : ""}`}
            onClick={() => setShowCaptions((v) => !v)}
          >
            {showCaptions ? <EyeSlash size={14} /> : <Eye size={14} />}
            {showCaptions ? "切到纯画面无字" : "恢复台词与旁白"}
          </button>
          <label className="novel-check-inline">
            <input
              type="checkbox"
              checked={onlyWithImages}
              onChange={(e) => setOnlyWithImages(e.target.checked)}
            />
            只看已出图
          </label>
          <button
            type="button"
            className="novel-btn novel-btn--sm"
            disabled={!displayedScenes.length}
            onClick={handleExportHtml}
          >
            <DownloadSimple size={14} /> 导出连环画 HTML
          </button>
        </div>
      </div>

      {displayedScenes.length === 0 ? (
        <div className="novel-empty">
          {onlyWithImages
            ? "当前筛选下还没有已出图的分镜，可取消勾选「只看已出图」或在分镜工作台先出图。"
            : "暂无分镜可阅读，请先在「章节与拆景」提取连续分镜。"}
        </div>
      ) : layout === "theater" ? (
        <div className="novel-reader-theater">
          <div className="novel-reader-theater__nav">
            <button
              type="button"
              className="novel-btn novel-btn--sm"
              disabled={clampedIndex <= 0}
              onClick={() => setTheaterIndex((prev) => Math.max(0, prev - 1))}
            >
              <CaretLeft size={14} /> 上一格
            </button>
            <span className="novel-reader-theater__counter">
              第 {clampedIndex + 1} / {displayedScenes.length} 格（支持键盘 ← / → 翻页）
            </span>
            <button
              type="button"
              className="novel-btn novel-btn--sm"
              disabled={clampedIndex >= displayedScenes.length - 1}
              onClick={() => setTheaterIndex((prev) => Math.min(displayedScenes.length - 1, prev + 1))}
            >
              下一格 <CaretRight size={14} />
            </button>
          </div>
          {renderFrame(displayedScenes[clampedIndex], clampedIndex, true)}
          <div className="novel-reader-filmstrip">
            {displayedScenes.map((s, idx) => {
              const { primary } = resolveSceneImages(s, runPreviews);
              return (
                <button
                  key={s.id}
                  type="button"
                  className={`novel-reader-filmstrip__item${idx === clampedIndex ? " is-active" : ""}`}
                  onClick={() => setTheaterIndex(idx)}
                  title={`#${idx + 1} ${s.title}`}
                >
                  {primary ? <img src={primary.thumbnailUrl} alt={s.title} /> : <span>#{idx + 1}</span>}
                </button>
              );
            })}
          </div>
        </div>
      ) : (
        <div className={layout === "grid" ? "novel-reader-grid" : "novel-reader-strip"}>
          {displayedScenes.map((scene, idx) => renderFrame(scene, idx, false))}
        </div>
      )}
    </section>
  );
}
