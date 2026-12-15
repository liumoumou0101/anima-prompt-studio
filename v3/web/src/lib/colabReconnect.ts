import { apiRequest } from "./api";
import { notifyLoraEnvironmentChanged } from "./loraLibrary";
import type { CloudCatalogResponse } from "./cloudModelCatalog";

export const COLAB_RECONNECTED_EVENT = "anima-colab-reconnected";

export interface QuickRemoteProfile {
  id: string;
  display_name: string;
  connection_type: "ssh" | "http" | "local";
  http_base_url?: string;
  enabled: boolean;
  connection_ready: boolean;
}

export interface ParsedConnectionInput {
  connectionText: string;
  apiKey?: string;
  hasEmbeddedKey: boolean;
  detectedUrl: string;
  kind: "json" | "url_and_key" | "url_only" | "unknown";
}

export function notifyColabReconnected(profileId: string) {
  if (!profileId) return;
  notifyLoraEnvironmentChanged(profileId);
  window.dispatchEvent(new CustomEvent(COLAB_RECONNECTED_EVENT, { detail: { profileId } }));
}

export function subscribeColabReconnected(handler: (profileId: string) => void): () => void {
  const listener = (event: Event) => {
    const profileId = (event as CustomEvent<{ profileId?: string }>).detail?.profileId;
    if (profileId) handler(profileId);
  };
  window.addEventListener(COLAB_RECONNECTED_EVENT, listener);
  return () => window.removeEventListener(COLAB_RECONNECTED_EVENT, listener);
}

function cleanRawKey(raw: string): string {
  const trimmed = raw.trim();
  const withoutHeader = trimmed.replace(/^authorization\s*:\s*/i, "").trim();
  return withoutHeader.replace(/^bearer\s+/i, "").trim();
}

export function parseQuickConnectionInput(rawText: string): ParsedConnectionInput {
  const text = rawText.trim();
  if (!text) {
    return { connectionText: "", hasEmbeddedKey: false, detectedUrl: "", kind: "unknown" };
  }

  // 1. JSON connection bundle (from Colab Cell 4 one-click copy button or moss_connection.json)
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const baseUrl = typeof parsed.base_url === "string" ? parsed.base_url.trim() : "";
      const embeddedKey = typeof parsed.api_key === "string" && parsed.api_key.trim().length > 0;
      if (baseUrl.startsWith("https://")) {
        return {
          connectionText: text,
          hasEmbeddedKey: embeddedKey,
          detectedUrl: baseUrl,
          kind: "json",
        };
      }
    } catch {
      /* Fall through to text parsing. */
    }
  }

  // 2. Multi-line text: e.g. line 1 URL + line 2 key (or labelled lines from Colab output)
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const urlMatch = text.match(/https:\/\/[^\s"'<>]+/i);
  const detectedUrl = urlMatch ? urlMatch[0].replace(/[,.;)]+$/, "") : "";

  if (detectedUrl) {
    // Look for a separate token line or key field
    const keyLine = lines.find((line) => {
      if (line.includes(detectedUrl)) return false;
      if (/^(?:api\s*地址|网页入口|连接配置|模型目录|接口文档)/i.test(line)) return false;
      const cleaned = cleanRawKey(line.replace(/^(?:本次访问密钥|访问密钥|密钥|token|api[_\s-]?key)\s*[:：]\s*/i, ""));
      return cleaned.length >= 12 && !cleaned.includes(" ");
    });
    if (keyLine) {
      const extractedKey = cleanRawKey(
        keyLine.replace(/^(?:本次访问密钥|访问密钥|密钥|token|api[_\s-]?key)\s*[:：]\s*/i, ""),
      );
      return {
        connectionText: detectedUrl,
        apiKey: extractedKey,
        hasEmbeddedKey: true,
        detectedUrl,
        kind: "url_and_key",
      };
    }
    return {
      connectionText: detectedUrl,
      hasEmbeddedKey: false,
      detectedUrl,
      kind: "url_only",
    };
  }

  return { connectionText: text, hasEmbeddedKey: false, detectedUrl: "", kind: "unknown" };
}

export interface QuickReconnectResult {
  profile: QuickRemoteProfile;
  devices: string[];
  readyModels: number;
  totalModels: number;
  catalogStatus: string;
}

export async function quickReconnectColab(options: {
  rawText: string;
  apiKey?: string;
  targetProfileId?: string;
  displayName: string;
  onStep?: (label: string) => void;
}): Promise<QuickReconnectResult> {
  const parsed = parseQuickConnectionInput(options.rawText);
  if (!parsed.connectionText) {
    throw new Error("请先粘贴 Colab 连接包或 HTTPS 地址。");
  }
  const explicitKey = cleanRawKey(options.apiKey || "");
  const effectiveKey = explicitKey || parsed.apiKey || "";

  options.onStep?.("1/3 正在保存并更新 Colab 连接…");
  const saved = await apiRequest<QuickRemoteProfile>("/api/v3/settings/temporary-connections/import", {
    method: "POST",
    body: JSON.stringify({
      connection_text: parsed.connectionText,
      ...(effectiveKey ? { api_key: effectiveKey } : parsed.hasEmbeddedKey ? {} : { api_key: "" }),
      display_name: options.displayName.trim() || "Colab 云端 ComfyUI",
      ...(options.targetProfileId ? { target_profile_id: options.targetProfileId } : {}),
    }),
  });

  options.onStep?.("2/3 正在检测 ComfyUI 连通性与工作流…");
  let devices: string[] = [];
  try {
    const testRes = await apiRequest<{ ok: true; devices?: string[] }>(
      `/api/v3/settings/remote-profiles/${encodeURIComponent(saved.id)}/test-connection?inspect_templates=true`,
      { method: "POST", body: JSON.stringify({}) },
    );
    devices = testRes.devices || [];
  } catch (caught) {
    const msg = caught instanceof Error ? caught.message : "连接检测失败";
    throw new Error(`连接已保存，但连通性测试失败：${msg}`);
  }

  options.onStep?.("3/3 正在刷新云端模型目录…");
  let readyModels = 0;
  let totalModels = 0;
  let catalogStatus = "unchecked";
  try {
    const catalog = await apiRequest<CloudCatalogResponse>(
      `/api/v3/settings/remote-profiles/${encodeURIComponent(saved.id)}/model-catalog/refresh`,
      { method: "POST" },
    );
    catalogStatus = catalog.status;
    totalModels = catalog.items?.length || 0;
    readyModels = catalog.items?.filter((item) => item.ready).length || 0;
  } catch {
    /* Non-fatal if gateway doesn't expose catalog; connection itself is verified. */
  }

  notifyColabReconnected(saved.id);
  return { profile: saved, devices, readyModels, totalModels, catalogStatus };
}
