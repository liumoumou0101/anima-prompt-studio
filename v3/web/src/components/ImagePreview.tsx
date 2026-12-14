import {useRef, useState} from "react";
import {useBodyScrollLock} from "../lib/useBodyScrollLock";
import {copyImageFileToClipboard} from "../lib/copyImage";
import Lightbox from "yet-another-react-lightbox";
import Zoom from "yet-another-react-lightbox/plugins/zoom";
import "yet-another-react-lightbox/styles.css";

export type PreviewImage = {src: string; alt: string; path?: string | null; width?: number; height?: number;
  positive?: string; negative?: string; parameters?: Record<string, unknown>};

/** One viewer for gallery originals and generation results. No image is fetched until opened. */
export function ImagePreview({images, index, onClose}: {images: PreviewImage[]; index: number; onClose: () => void}) {
  const [current, setCurrent] = useState(index);
  const [initialIndex, setInitialIndex] = useState(index);
  const [details, setDetails] = useState(false);
  const [copying, setCopying] = useState(false);
  const [feedback, setFeedback] = useState("");
  const copyLock = useRef(false);
  useBodyScrollLock(index >= 0 && images.length > 0);
  if (index !== initialIndex) {
    setInitialIndex(index);
    setCurrent(index);
  }
  if (index < 0 || !images.length) return null;
  const currentIndex = Math.max(0, Math.min(current, images.length - 1));
  const item = images[currentIndex];
  async function copyOriginal() {
    if (!item.path || copyLock.current) return;
    copyLock.current = true; setCopying(true); setFeedback("");
    try {
      await copyImageFileToClipboard(item.path);
      setFeedback("已复制原图文件");
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : "复制原图失败");
    } finally {copyLock.current = false; setCopying(false);}
  }
  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback(`已复制${label}`);
    } catch {setFeedback("复制失败，请手动复制");}
  }
  // Polling recreates slides; Lightbox must reapply the browsing position, not the opening index.
  return <Lightbox open close={onClose} index={currentIndex} slides={images} plugins={[Zoom]}
    noScroll={{disabled: true}}
    carousel={{finite: true, preload: 1}} zoom={{scrollToZoom: true, maxZoomPixelRatio: 4, doubleClickMaxStops: 2}}
    on={{view: ({index: next}) => {setCurrent(next); setFeedback("");}}}
    labels={{Close: "关闭预览", Previous: "上一张", Next: "下一张", "Zoom in": "放大", "Zoom out": "缩小"}}
    toolbar={{buttons: [
      ...(item.path ? [<button key="copy-original" className="yarl__button" disabled={copying} onClick={() => void copyOriginal()}>{copying ? "复制中…" : "复制原图"}</button>] : []),
      <button key="details" className="yarl__button" aria-pressed={details} onClick={() => setDetails(value => !value)}>图片信息</button>,
      "close",
    ]}}
    render={{controls: () => <>
      <div className="image-preview-caption">
        <span>{currentIndex + 1} / {images.length} · {item.alt}</span>
        {item.width && item.height ? <small> · {item.width}×{item.height}</small> : null}
        {feedback && <small> · {feedback}</small>}
      </div>
      {details && <aside className="image-preview-info" aria-label="预览图片信息"><h2>{item.alt}</h2>
        {item.width && item.height && <p>{item.width} × {item.height}</p>}
        <dl>{Object.entries(item.parameters || {}).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{String(value)}</dd></div>)}</dl>
        {item.positive !== undefined && <><div className="image-preview-info__heading"><h3>正向提示词</h3>{item.positive && <button type="button" onClick={() => void copyText(item.positive!, "正向提示词")}>复制</button>}</div><p>{item.positive || "未记录"}</p></>}
        {item.negative !== undefined && <><div className="image-preview-info__heading"><h3>负向提示词</h3>{item.negative && <button type="button" onClick={() => void copyText(item.negative!, "负向提示词")}>复制</button>}</div><p>{item.negative || "空"}</p></>}
        <a href={item.src} target="_blank" rel="noreferrer">在新标签页打开原图</a>
        <button onClick={() => setDetails(false)}>收起图片信息</button>
      </aside>}
    </>}} />;
}
