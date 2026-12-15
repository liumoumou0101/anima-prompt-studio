import { useEffect, useRef, useState } from "react";
import { apiRequest } from "../lib/api";
import {
  parseQuickConnectionInput,
  quickReconnectColab,
  type QuickReconnectResult,
  type QuickRemoteProfile,
} from "../lib/colabReconnect";

export function QuickColabReconnectModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const [profiles, setProfiles] = useState<QuickRemoteProfile[]>([]);
  const [targetId, setTargetId] = useState<string>("");
  const [displayName, setDisplayName] = useState("Colab 云端 ComfyUI");
  const [rawText, setRawText] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState("");
  const [error, setError] = useState("");
  const [result, setResult] = useState<QuickReconnectResult | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!open) {
      setRawText("");
      setApiKey("");
      setError("");
      setStep("");
      setResult(null);
      return;
    }
    let active = true;
    void apiRequest<{ items?: QuickRemoteProfile[] }>("/api/v3/settings/remote-profiles")
      .then((res) => {
        if (!active) return;
        const httpProfiles = (res.items || []).filter((item) => item.connection_type === "http");
        setProfiles(httpProfiles);
        if (httpProfiles.length > 0) {
          const preferred = httpProfiles.find((p) => p.enabled) || httpProfiles[0];
          setTargetId(preferred.id);
          setDisplayName(preferred.display_name);
        } else {
          setTargetId("__new__");
          setDisplayName("Colab 云端 ComfyUI");
        }
      })
      .catch(() => {
        if (active) setTargetId("__new__");
      });
    return () => {
      active = false;
    };
  }, [open]);

  if (!open) return null;

  const parsed = parseQuickConnectionInput(rawText);
  const needsSeparateKey = Boolean(rawText.trim()) && !parsed.hasEmbeddedKey;

  async function runReconnect(textToUse: string, keyToUse: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    setResult(null);
    try {
      const res = await quickReconnectColab({
        rawText: textToUse,
        apiKey: keyToUse,
        targetProfileId: targetId && targetId !== "__new__" ? targetId : undefined,
        displayName,
        onStep: setStep,
      });
      setResult(res);
      setRawText("");
      setApiKey("");
      setStep("");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "快速重连失败，请检查粘贴内容与 Colab 运行状态。");
      setStep("");
    } finally {
      setBusy(false);
    }
  }

  async function pasteFromClipboardAndConnect() {
    if (busy) return;
    setError("");
    if (!navigator.clipboard?.readText) {
      setError("当前浏览器不支持自动读取剪贴板，请直接点击下方输入框按 Ctrl+V 粘贴。");
      inputRef.current?.focus();
      return;
    }
    try {
      const clip = (await navigator.clipboard.readText()).trim();
      if (!clip) {
        setError("剪贴板为空，请先在 Colab 第 4 格点击「一键复制连接包」。");
        return;
      }
      setRawText(clip);
      const check = parseQuickConnectionInput(clip);
      if (check.kind === "json" || check.kind === "url_and_key") {
        await runReconnect(clip, "");
      } else if (check.kind === "url_only") {
        setError("已填入公网地址，未检测到密钥；如需认证请在下方补填访问密钥后再点「立即重连」。");
      } else {
        setError("剪贴板内容不像有效的 Colab 连接包（请先在 Colab 第 4 格点击「一键复制连接包」）。");
      }
    } catch {
      setError("浏览器未授予剪贴板读取权限，请直接点击下方输入框按 Ctrl+V 粘贴后点「立即重连」。");
      inputRef.current?.focus();
    }
  }

  return (
    <div
      className="quick-reconnect-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <section className="quick-reconnect-modal" role="dialog" aria-modal="true" aria-labelledby="quick-reconnect-title">
        <header className="quick-reconnect-modal__header">
          <div>
            <h2 id="quick-reconnect-title">快速重连 Colab</h2>
            <p>在 Colab 第 4 格点「一键复制连接包」，回来点下方按钮即可一步更新连接、检测连通并刷新云端模型。</p>
          </div>
          <button type="button" disabled={busy} onClick={onClose} aria-label="关闭快速重连">
            关闭
          </button>
        </header>

        <div className="quick-reconnect-modal__body">
          <div className="quick-reconnect-modal__target">
            <label>
              更新目标连接
              <select
                aria-label="更新目标连接"
                value={targetId}
                disabled={busy}
                onChange={(e) => {
                  const next = e.target.value;
                  setTargetId(next);
                  const found = profiles.find((p) => p.id === next);
                  setDisplayName(found ? found.display_name : "Colab 云端 ComfyUI");
                }}
              >
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    更新：{p.display_name}（保留模型与工作流偏好）
                  </option>
                ))}
                <option value="__new__">+ 新建临时连接</option>
              </select>
            </label>
            {targetId === "__new__" && (
              <label>
                连接名称
                <input
                  aria-label="新连接名称"
                  value={displayName}
                  disabled={busy}
                  onChange={(e) => setDisplayName(e.target.value)}
                />
              </label>
            )}
          </div>

          <div className="quick-reconnect-modal__primary-row">
            <button
              type="button"
              className="quick-reconnect-primary"
              disabled={busy}
              onClick={() => void pasteFromClipboardAndConnect()}
            >
              {busy ? step || "正在重连…" : "从剪贴板一键重连"}
            </button>
          </div>

          <label className="quick-reconnect-modal__field">
            <span>或在此按 Ctrl+V 粘贴连接包（支持 JSON 整包 / 两行地址+密钥）</span>
            <textarea
              ref={inputRef}
              aria-label="粘贴 Colab 连接包"
              rows={4}
              value={rawText}
              disabled={busy}
              spellCheck={false}
              autoComplete="off"
              placeholder='粘贴 Colab 第 4 格复制的 JSON 连接包，或直接粘贴两行（第一行 https://...，第二行密钥）'
              onChange={(e) => {
                setRawText(e.target.value);
                setError("");
              }}
            />
          </label>

          {parsed.detectedUrl && (
            <p className="quick-reconnect-modal__detected" role="status">
              已识别地址：{parsed.detectedUrl}
              {parsed.hasEmbeddedKey ? " · 已包含访问密钥" : " · 未检测到密钥"}
            </p>
          )}

          {needsSeparateKey && (
            <label className="quick-reconnect-modal__field">
              <span>访问密钥（纯地址模式可选填）</span>
              <input
                type="password"
                aria-label="快速重连访问密钥"
                value={apiKey}
                disabled={busy}
                autoComplete="new-password"
                placeholder="如粘贴的是 JSON 整包则无需填写"
                onChange={(e) => setApiKey(e.target.value)}
              />
            </label>
          )}

          {error && (
            <p className="quick-reconnect-modal__error" role="alert">
              {error}
            </p>
          )}

          {result && (
            <div className="quick-reconnect-modal__success" role="status">
              <strong>重连成功 · {result.profile.display_name}</strong>
              <p>
                GPU：{result.devices.length ? result.devices.join("、") : "已连通"}
                {result.totalModels > 0 ? ` · 云端已就绪 ${result.readyModels} / ${result.totalModels} 款模型` : ""}
              </p>
              <p>当前工作台已自动刷新执行环境，关闭后即可直接生成图像。</p>
            </div>
          )}
        </div>

        <footer className="quick-reconnect-modal__footer">
          <button type="button" disabled={busy} onClick={onClose}>
            {result ? "完成并返回工作台" : "取消"}
          </button>
          <button
            type="button"
            className="quick-reconnect-submit"
            disabled={busy || !rawText.trim()}
            onClick={() => void runReconnect(rawText, apiKey)}
          >
            {busy ? "处理中…" : "立即重连并刷新目录"}
          </button>
        </footer>
      </section>
    </div>
  );
}
