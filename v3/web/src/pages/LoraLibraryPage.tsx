import {useEffect, useMemo, useRef, useState} from "react";
import {apiRequest} from "../lib/api";
import {
  LORA_MAX_WEIGHT,
  LORA_MIN_WEIGHT,
  batchUpdateLibraryLoras,
  conflictGroupLabels,
  createLoraPresetFromWorkflow,
  deleteLibraryLora,
  deleteLoraPreset,
  families,
  getLoraSyncJob,
  libraryPath,
  listLoraPresets,
  loraCategories,
  loraCategoryOrder,
  loraSearchText,
  loraSubcategoryPresets,
  normalizeLoraCategory,
  startLoraSync,
  turboCompatLabels,
  turboCompatShortLabels,
  updateLibraryLora,
  updateLoraPreset,
  uploadLoraCover,
  type LibraryListing,
  type LibraryLora,
  type LoraCategory,
  type LoraFamily,
  type LoraPreset,
  type LoraTurboCompat,
  type SyncJob,
} from "../lib/loraLibrary";
import type {ModelProfileOption} from "../lib/types";
import "../components/loraLibrary.css";

function AssetEditor({
  asset,
  profiles,
  onSaved,
  onCoverChanged,
  onClose,
}: {
  asset: LibraryLora;
  profiles: ModelProfileOption[];
  onSaved: () => void;
  onCoverChanged: (updated: LibraryLora) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(asset.name);
  const [family, setFamily] = useState(asset.family);
  const [category, setCategory] = useState<LoraCategory>(normalizeLoraCategory(asset.category));
  const [subcategory, setSubcategory] = useState(asset.subcategory || "");
  const [conflictGroup, setConflictGroup] = useState(asset.conflict_group || "");
  const [turboCompat, setTurboCompat] = useState<LoraTurboCompat>(asset.turbo_compat || "");
  const [recommendedModels, setRecommendedModels] = useState(asset.recommended_models || "");
  const [favorite, setFavorite] = useState(Boolean(asset.favorite));
  const [summary, setSummary] = useState(asset.summary || "");
  const [weightHint, setWeightHint] = useState(asset.weight_hint || "");
  const [notes, setNotes] = useState(asset.notes || "");
  const [tagsText, setTagsText] = useState((asset.tags || []).join("、"));
  const [models, setModels] = useState(asset.model_profiles);
  const [words, setWords] = useState(asset.trigger_words.join("\n"));
  const [weight, setWeight] = useState(String(asset.weight));
  const [clip, setClip] = useState(asset.clip_weight?.toString() || "");
  const [coverUrl, setCoverUrl] = useState(asset.cover_thumbnail_url || "");
  const [coverBusy, setCoverBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const options = profiles.filter(p => (p.family || "anima").toLowerCase() === family);
  const subSuggestions = loraSubcategoryPresets[category] || [];

  async function handleCoverUpload(file: File | undefined) {
    if (!file || coverBusy) return;
    setCoverBusy(true);
    setError("");
    try {
      const updated = await uploadLoraCover(asset.sha256, file);
      setCoverUrl(updated.cover_thumbnail_url || "");
      onCoverChanged(updated);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setCoverBusy(false);
    }
  }

  async function handleClearCover() {
    if (coverBusy) return;
    setCoverBusy(true);
    setError("");
    try {
      const updated = await updateLibraryLora(asset.sha256, {cover_image: ""});
      setCoverUrl("");
      onCoverChanged(updated);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setCoverBusy(false);
    }
  }

  return (
    <form
      onSubmit={async event => {
        event.preventDefault();
        if (busy) return;
        setBusy(true);
        setError("");
        try {
          const parsedTags = [
            ...new Set(
              tagsText
                .split(/[\n,，、]+/)
                .map(s => s.trim())
                .filter(Boolean),
            ),
          ];
          await updateLibraryLora(asset.sha256, {
            name: name.trim(),
            family,
            category,
            subcategory: subcategory.trim(),
            conflict_group: conflictGroup,
            turbo_compat: turboCompat,
            recommended_models: recommendedModels.trim(),
            favorite,
            summary: summary.trim(),
            weight_hint: weightHint.trim(),
            notes: notes.trim(),
            tags: parsedTags,
            model_profiles: models,
            trigger_words: [...new Set(words.split("\n").map(s => s.trim()).filter(Boolean))],
            weight: Number(weight),
            clip_weight: clip === "" ? null : Number(clip),
          });
          onSaved();
        } catch (e) {
          setError((e as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <fieldset disabled={busy}>
        <legend>编辑资料</legend>
        <div className="lora-cover-editor">
          {coverUrl ? (
            <img className="lora-cover-editor__img" src={coverUrl} alt={asset.name} />
          ) : (
            <div className="lora-cover-editor__empty">暂无封面参考图</div>
          )}
          <div className="lora-actions">
            <label className="lora-upload-label">
              {coverBusy ? "正在上传…" : "上传封面图"}
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                disabled={coverBusy || busy}
                onChange={e => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  void handleCoverUpload(file);
                }}
              />
            </label>
            {coverUrl && (
              <button type="button" disabled={coverBusy || busy} onClick={() => void handleClearCover()}>
                清除封面
              </button>
            )}
          </div>
        </div>
        <label>
          显示名称
          <input required maxLength={200} value={name} onChange={e => setName(e.target.value)} />
        </label>
        <div className="lora-fields">
          <label className="lora-field-grow">
            功能分类
            <select value={category} onChange={e => setCategory(e.target.value as LoraCategory)}>
              {loraCategoryOrder.map(id => (
                <option key={id} value={id}>
                  {loraCategories[id]}
                </option>
              ))}
            </select>
          </label>
          <label className="lora-field-grow">
            二级子分组
            <input
              maxLength={60}
              list={`lora-subcat-${asset.sha256.slice(0, 8)}`}
              placeholder="例如：画师风格 / 抱起悬空体位"
              value={subcategory}
              onChange={e => setSubcategory(e.target.value)}
            />
            <datalist id={`lora-subcat-${asset.sha256.slice(0, 8)}`}>
              {subSuggestions.map(sub => (
                <option key={sub} value={sub} />
              ))}
            </datalist>
          </label>
        </div>
        <div className="lora-fields">
          <label className="lora-field-grow">
            Turbo 兼容性
            <select value={turboCompat} onChange={e => setTurboCompat(e.target.value as LoraTurboCompat)}>
              <option value="">不适用 / 未标注</option>
              <option value="good">Turbo 适用（全系可用）</option>
              <option value="caution">推荐 Aesthetic/Base（Turbo 偏弱）</option>
              <option value="avoid">⚠ 不适合 Turbo（容易丢失/极慢）</option>
            </select>
          </label>
          <label className="lora-field-grow">
            适用模型标注
            <input
              maxLength={120}
              placeholder="例如：Anima Aesthetic / Base（不适合 Turbo）"
              value={recommendedModels}
              onChange={e => setRecommendedModels(e.target.value)}
            />
          </label>
        </div>
        <div className="lora-fields">
          <label className="lora-field-grow">
            互斥/叠用提醒组
            <select value={conflictGroup} onChange={e => setConflictGroup(e.target.value)}>
              <option value="">无（可自由叠用）</option>
              {Object.entries(conflictGroupLabels).map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="lora-model-choice">
            <input type="checkbox" checked={favorite} onChange={e => setFavorite(e.target.checked)} />
            收藏置顶
          </label>
        </div>
        <label>
          一句话用途说明
          <input
            maxLength={240}
            placeholder="例如：双向俯仰角滑块，改变相机机位与透视"
            value={summary}
            onChange={e => setSummary(e.target.value)}
          />
        </label>
        <label>
          推荐权重与方向提示
          <input
            maxLength={200}
            placeholder="例如：-1.5 ~ +1.5（负=低角仰拍，正=高角俯拍）"
            value={weightHint}
            onChange={e => setWeightHint(e.target.value)}
          />
        </label>
        <label>
          模型系列
          <select
            value={family}
            onChange={e => {
              setFamily(e.target.value as LoraFamily);
              setModels([]);
            }}
          >
            {Object.entries(families).map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {family !== "unknown" && (
          <fieldset>
            <legend>限定底模（可选）</legend>
            <small>未勾选时，所选系列的工作台均可选择此项（40 层 Anima 2.9B 需显式勾选才允许加载）。</small>
            {[...new Set([...options.map(p => p.id), ...models])].map(id => (
              <label className="lora-model-choice" key={id}>
                <input
                  type="checkbox"
                  checked={models.includes(id)}
                  onChange={e => setModels(prev => (e.target.checked ? [...prev, id] : prev.filter(m => m !== id)))}
                />
                {options.find(p => p.id === id)?.display_name || id}
              </label>
            ))}
          </fieldset>
        )}
        <div className="lora-fields">
          <label>
            默认权重
            <input
              type="number"
              required
              step="any"
              min={LORA_MIN_WEIGHT}
              max={LORA_MAX_WEIGHT}
              value={weight}
              onChange={e => setWeight(e.target.value)}
            />
          </label>
          {family !== "moss" && family !== "krea" && (
            <label>
              默认文本编码器权重
              <input
                type="number"
                step="any"
                min={LORA_MIN_WEIGHT}
                max={LORA_MAX_WEIGHT}
                placeholder="跟随权重"
                value={clip}
                onChange={e => setClip(e.target.value)}
              />
            </label>
          )}
        </div>
        <label>
          触发词（每行一项）
          <textarea value={words} onChange={e => setWords(e.target.value)} />
        </label>
        <label>
          检索关键词（顿号、逗号或换行分隔）
          <input
            placeholder="例如：仰拍、俯拍、低角度、透视"
            value={tagsText}
            onChange={e => setTagsText(e.target.value)}
          />
        </label>
        <label>
          详细用法与避坑备注
          <textarea rows={3} maxLength={2000} value={notes} onChange={e => setNotes(e.target.value)} />
        </label>
        <div className="lora-actions">
          <button type="submit" disabled={!name.trim()}>
            保存资料
          </button>
          <button type="button" onClick={onClose}>
            取消
          </button>
        </div>
      </fieldset>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}

function PresetEditor({
  preset,
  onSaved,
  onClose,
}: {
  preset: LoraPreset;
  onSaved: () => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(preset.name);
  const [family, setFamily] = useState<LoraFamily>(preset.family);
  const [notes, setNotes] = useState(preset.notes);
  const [loras, setLoras] = useState(preset.loras);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  return (
    <form
      onSubmit={async event => {
        event.preventDefault();
        if (busy || !name.trim() || !loras.length) return;
        setBusy(true);
        setError("");
        try {
          await updateLoraPreset(preset.id, {
            name: name.trim(),
            family,
            model_profile_id: preset.model_profile_id,
            workflow_profile_id: preset.workflow_profile_id,
            loras: loras.map(item => ({
              logical_id: item.logical_id,
              sha256: item.sha256 ?? null,
              file_name: item.file_name,
              weight: item.weight,
              clip_weight: item.clip_weight ?? null,
              enabled: item.enabled !== false,
              trigger_words: item.trigger_words || [],
            })),
            param_overrides: preset.param_overrides,
            cover_image: preset.cover_image,
            notes: notes.trim(),
          });
          onSaved();
        } catch (e) {
          setError((e as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <fieldset disabled={busy}>
        <legend>编辑效果套装</legend>
        <label>
          套装名称
          <input required maxLength={120} value={name} onChange={e => setName(e.target.value)} />
        </label>
        <label>
          适用系列
          <select value={family} onChange={e => setFamily(e.target.value as LoraFamily)}>
            {Object.entries(families).map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <div className="lora-preset-edit-list">
          {loras.map((item, idx) => (
            <div className="lora-preset-edit-row" key={item.sha256 || `${item.logical_id}-${idx}`}>
              <span>
                {idx + 1}. {item.display_name || item.file_name}
              </span>
              <input
                type="number"
                step="0.05"
                min={LORA_MIN_WEIGHT}
                max={LORA_MAX_WEIGHT}
                aria-label={`权重 ${item.display_name || item.file_name}`}
                value={item.weight}
                onChange={e => {
                  const next = Number(e.target.value);
                  if (!Number.isNaN(next)) {
                    setLoras(prev => prev.map((row, i) => (i === idx ? {...row, weight: next} : row)));
                  }
                }}
              />
              {loras.length > 1 && (
                <button
                  type="button"
                  onClick={() => setLoras(prev => prev.filter((_, i) => i !== idx))}
                >
                  移除
                </button>
              )}
            </div>
          ))}
        </div>
        <label>
          备注
          <textarea value={notes} onChange={e => setNotes(e.target.value)} />
        </label>
        <div className="lora-actions">
          <button type="submit" disabled={!name.trim() || !loras.length}>
            保存套装
          </button>
          <button type="button" onClick={onClose}>
            取消
          </button>
        </div>
      </fieldset>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}

interface ColabRemoteOption {
  id: string;
  display_name: string;
  connection_type?: string;
  http_base_url?: string;
  enabled?: boolean;
  is_default?: boolean;
}

export function LoraLibraryPage({profiles = []}: {profiles?: ModelProfileOption[]}) {
  const [tab, setTab] = useState<"files" | "presets">("files");
  const [list, setList] = useState<LibraryListing | null>(null);
  const [presets, setPresets] = useState<LoraPreset[] | null>(null);
  const [remotes, setRemotes] = useState<ColabRemoteOption[]>([]);
  const [syncRemoteId, setSyncRemoteId] = useState("");
  const [syncJob, setSyncJob] = useState<SyncJob | null>(null);
  const syncAbortRef = useRef<AbortController | null>(null);
  const [revision, setRevision] = useState(0);
  const [presetRevision, setPresetRevision] = useState(0);
  const [family, setFamily] = useState("all");
  const [category, setCategory] = useState<"all" | "favorite" | "has_cover" | "no_cover" | LoraCategory>("all");
  const [turboFilter, setTurboFilter] = useState<"all" | "good" | "caution" | "avoid">("all");
  const [subcategory, setSubcategory] = useState("all");
  const [sortBy, setSortBy] = useState<"favorite" | "name" | "size" | "cover">("favorite");
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [editingPreset, setEditingPreset] = useState<string | null>(null);
  const [batchMode, setBatchMode] = useState(false);
  const [batchSelected, setBatchSelected] = useState<Set<string>>(() => new Set());
  const [batchCategory, setBatchCategory] = useState<"" | LoraCategory>("");
  const [batchSubcategory, setBatchSubcategory] = useState("");
  const [batchTurboCompat, setBatchTurboCompat] = useState<"" | "good" | "caution" | "avoid">("");
  const [importOpen, setImportOpen] = useState(false);
  const [importName, setImportName] = useState("");
  const [importFamily, setImportFamily] = useState<LoraFamily>("anima");
  const [importJson, setImportJson] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    setError("");
    void apiRequest<LibraryListing>(libraryPath, {signal: controller.signal})
      .then(data => {
        if (!controller.signal.aborted) setList(data);
      })
      .catch(e => {
        if (!controller.signal.aborted) setError((e as Error).message);
      });
    return () => controller.abort();
  }, [revision]);

  useEffect(() => {
    const controller = new AbortController();
    void apiRequest<{items?: ColabRemoteOption[]}>("/api/v3/settings/remote-profiles", {signal: controller.signal})
      .then(data => {
        if (controller.signal.aborted || !Array.isArray(data?.items)) return;
        const httpsRemotes = data.items.filter(
          item =>
            item &&
            item.enabled !== false &&
            item.connection_type === "http" &&
            typeof item.http_base_url === "string" &&
            item.http_base_url.startsWith("https://"),
        );
        setRemotes(httpsRemotes);
        setSyncRemoteId(prev => {
          if (prev && httpsRemotes.some(r => r.id === prev)) return prev;
          const preferred = httpsRemotes.find(r => r.is_default) || httpsRemotes[0];
          return preferred?.id || "";
        });
      })
      .catch(() => {
        /* Optional remote list. */
      });
    return () => controller.abort();
  }, []);

  useEffect(() => () => syncAbortRef.current?.abort(), []);

  useEffect(() => {
    if (tab !== "presets") return;
    const controller = new AbortController();
    setError("");
    void listLoraPresets(controller.signal)
      .then(data => {
        if (!controller.signal.aborted) setPresets(data.items);
      })
      .catch(e => {
        if (!controller.signal.aborted) setError((e as Error).message);
      });
    return () => controller.abort();
  }, [tab, presetRevision]);

  async function action(kind: "scan" | "open-folder") {
    setBusy(kind);
    setError("");
    setNotice("");
    try {
      if (kind === "scan") {
        const scanned = await apiRequest<LibraryListing>(libraryPath + "/scan", {method: "POST", body: "{}"});
        setList(scanned);
        setNotice("扫描完成。放在 anima/ 或 moss/ 子目录的新文件已自动归类。");
      } else {
        const result = await apiRequest<{opened: boolean; root_path: string}>(libraryPath + "/open-folder", {
          method: "POST",
          body: "{}",
        });
        setNotice(result.opened ? "已打开收件文件夹。" : "请在文件管理器中打开 " + result.root_path);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function handleRemoveAsset(asset: LibraryLora) {
    setBusy("delete:" + asset.sha256);
    setError("");
    setNotice("");
    try {
      await deleteLibraryLora(asset.sha256);
      if (selectedId === asset.id) setSelectedId(null);
      if (editing === asset.id) setEditing(null);
      setRevision(n => n + 1);
      setNotice(`已从资料库移除记录「${asset.name}」（未删除磁盘文件）。`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function handleDeletePreset(preset: LoraPreset) {
    setBusy("del-preset:" + preset.id);
    setError("");
    setNotice("");
    try {
      await deleteLoraPreset(preset.id);
      setPresetRevision(n => n + 1);
      setNotice(`已删除效果套装「${preset.name}」。`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function handleImportWorkflow() {
    if (!importName.trim() || !importJson.trim()) return;
    setBusy("import-workflow");
    setError("");
    setNotice("");
    try {
      const parsed = JSON.parse(importJson);
      const workflow = parsed && typeof parsed === "object" && "api_workflow" in parsed ? parsed.api_workflow : parsed;
      const created = await createLoraPresetFromWorkflow({
        name: importName.trim(),
        family: importFamily,
        workflow,
      });
      setImportOpen(false);
      setImportName("");
      setImportJson("");
      setPresetRevision(n => n + 1);
      setNotice(`已从工作流提取套装「${created.name}」（共 ${created.loras.length} 项 LoRA）。`);
    } catch (e) {
      setError(e instanceof SyntaxError ? "工作流 JSON 格式无效，请粘贴 ComfyUI API 格式 JSON。" : (e as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function handleToggleFavorite(asset: LibraryLora) {
    if (busy) return;
    setBusy("fav:" + asset.sha256);
    setError("");
    try {
      const updated = await updateLibraryLora(asset.sha256, {favorite: !asset.favorite});
      setList(prev =>
        prev
          ? {
              ...prev,
              items: prev.items.map(item => (item.sha256 === asset.sha256 ? updated : item)),
            }
          : prev,
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  function replaceAssetInList(updated: LibraryLora) {
    setList(prev =>
      prev ? {...prev, items: prev.items.map(item => (item.sha256 === updated.sha256 ? updated : item))} : prev,
    );
  }

  async function handleBatchApply(patch: Parameters<typeof batchUpdateLibraryLoras>[1], label: string) {
    const shas = [...batchSelected];
    if (!shas.length || busy) return;
    setBusy("batch-edit");
    setError("");
    setNotice("");
    try {
      const res = await batchUpdateLibraryLoras(shas, patch);
      setRevision(n => n + 1);
      setNotice(`批量操作成功：已更新 ${res.updated} 项 LoRA（${label}）。`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function handleBulkCloudSync(explicitShas?: string[]) {
    if (!syncRemoteId || busy) return;
    const targets = explicitShas
      ? (list?.items || []).filter(item => item.valid && item.present && explicitShas.includes(item.sha256))
      : (entries || []).filter(item => item.valid && item.present).slice(0, 256);
    if (!targets.length) {
      setError("当前没有可同步的本地有效 LoRA。");
      return;
    }
    syncAbortRef.current?.abort();
    const controller = new AbortController();
    syncAbortRef.current = controller;
    setBusy("bulk-sync");
    setError("");
    setNotice("");
    setSyncJob({
      id: "",
      state: "queued",
      progress: 0,
      total: targets.length,
      completed: 0,
      message: `正在提交 ${targets.length} 个 LoRA 同步任务…`,
      results: [],
    });
    try {
      let current = await startLoraSync(
        syncRemoteId,
        targets.map(item => item.sha256),
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setSyncJob(current);
      while (current.state === "queued" || current.state === "running") {
        await new Promise(resolve => window.setTimeout(resolve, 700));
        if (controller.signal.aborted) return;
        current = await getLoraSyncJob(current.id, controller.signal);
        if (controller.signal.aborted) return;
        setSyncJob(current);
      }
      if (current.state === "failed") {
        setError(current.error || current.message || "云盘批量同步失败。");
      } else {
        const results = current.results || [];
        const uploadedCount = results.filter(r => (r.uploaded_bytes || 0) > 0).length;
        const reusedCount = results.length - uploadedCount;
        setNotice(
          `云盘同步完成：共 ${results.length} 个 LoRA（新上传 ${uploadedCount} 个，云盘/环境已有 ${reusedCount} 个）。后续重启 Colab 将自动预加载。`,
        );
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        setError((e as Error).message);
      }
    } finally {
      if (!controller.signal.aborted) {
        setBusy("");
      }
    }
  }

  const familyEntries = useMemo(
    () => list?.items.filter(a => family === "all" || a.family === family) || [],
    [list, family],
  );

  const categoryCounts = useMemo(() => {
    const counts: Record<LoraCategory, number> = {
      style: 0,
      detail: 0,
      slider: 0,
      effect: 0,
      background: 0,
      pose_r18: 0,
      character: 0,
      other: 0,
    };
    for (const item of familyEntries) {
      counts[normalizeLoraCategory(item.category)] += 1;
    }
    return counts;
  }, [familyEntries]);

  const favoriteCount = useMemo(() => familyEntries.filter(a => a.favorite).length, [familyEntries]);
  const withCoverCount = useMemo(() => familyEntries.filter(a => Boolean(a.cover_thumbnail_url)).length, [familyEntries]);
  const noCoverCount = familyEntries.length - withCoverCount;
  const turboCounts = useMemo(
    () => ({
      good: familyEntries.filter(a => a.turbo_compat === "good").length,
      caution: familyEntries.filter(a => a.turbo_compat === "caution").length,
      avoid: familyEntries.filter(a => a.turbo_compat === "avoid").length,
    }),
    [familyEntries],
  );

  const subcategoryCounts = useMemo(() => {
    if (category === "all" || category === "favorite" || category === "has_cover" || category === "no_cover") {
      return [] as Array<[string, number]>;
    }
    const map = new Map<string, number>();
    for (const item of familyEntries) {
      if (normalizeLoraCategory(item.category) !== category) continue;
      const sub = (item.subcategory || "").trim() || "未细分";
      map.set(sub, (map.get(sub) || 0) + 1);
    }
    return [...map.entries()].sort((a, b) => b[1] - a[1]);
  }, [familyEntries, category]);

  const normalizedQuery = query.trim().toLowerCase();
  const entries = useMemo(() => {
    if (!list) return undefined;
    const filtered = familyEntries.filter(a => {
      if (turboFilter !== "all" && a.turbo_compat !== turboFilter) return false;
      if (category === "favorite" && !a.favorite) return false;
      if (category === "has_cover" && !a.cover_thumbnail_url) return false;
      if (category === "no_cover" && Boolean(a.cover_thumbnail_url)) return false;
      if (
        category !== "all" &&
        category !== "favorite" &&
        category !== "has_cover" &&
        category !== "no_cover"
      ) {
        if (normalizeLoraCategory(a.category) !== category) return false;
        if (subcategory !== "all") {
          const sub = (a.subcategory || "").trim() || "未细分";
          if (sub !== subcategory) return false;
        }
      }
      return !normalizedQuery || loraSearchText(a).includes(normalizedQuery);
    });
    return [...filtered].sort((a, b) => {
      if (sortBy === "size") return b.size_bytes - a.size_bytes;
      if (sortBy === "cover") {
        const diff = Number(Boolean(b.cover_thumbnail_url)) - Number(Boolean(a.cover_thumbnail_url));
        if (diff !== 0) return diff;
      }
      if (sortBy === "favorite") {
        const diff = Number(Boolean(b.favorite)) - Number(Boolean(a.favorite));
        if (diff !== 0) return diff;
      }
      return a.name.localeCompare(b.name, "zh-Hans-CN");
    });
  }, [list, familyEntries, turboFilter, category, subcategory, normalizedQuery, sortBy]);

  const activeAsset = useMemo(() => {
    if (!entries?.length) return null;
    if (editing) return list?.items.find(a => a.id === editing) || null;
    if (selectedId) return entries.find(a => a.id === selectedId) || list?.items.find(a => a.id === selectedId) || null;
    return entries[0] || null;
  }, [entries, editing, selectedId, list]);

  const syncableCount = (entries || []).filter(item => item.valid && item.present).length;
  const totalSyncableCount = (list?.items || []).filter(item => item.valid && item.present).length;
  const isFilteredView = family !== "all" || category !== "all" || subcategory !== "all" || Boolean(query.trim());

  const filteredPresets = presets?.filter(
    p =>
      (family === "all" || p.family === family) &&
      (p.name + " " + p.notes + " " + p.loras.map(l => l.display_name || l.file_name).join(" "))
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );

  return (
    <section className="lora-library lora-library--workbench">
      <header>
        <div className="lora-header-top">
          <div>
            <h1>LoRA 资产库</h1>
            {tab === "files" && list && (
              <small>
                收件文件夹 · <code>{list.root_path}</code> · 共 {list.items.length} 项（已配封面 {withCoverCount} 项）
              </small>
            )}
          </div>
          <nav className="lora-tabs" aria-label="LoRA 管理视图">
            <button
              type="button"
              className={tab === "files" ? "is-active" : ""}
              onClick={() => setTab("files")}
            >
              LoRA 文件库{list ? ` (${list.items.length})` : ""}
            </button>
            <button
              type="button"
              className={tab === "presets" ? "is-active" : ""}
              onClick={() => setTab("presets")}
            >
              效果套装{presets ? ` (${presets.length})` : ""}
            </button>
          </nav>
        </div>

        {tab === "files" ? (
          <>
            <div className="lora-actions">
              <button disabled={!!busy} onClick={() => void action("open-folder")}>
                打开收件文件夹
              </button>
              <button disabled={!!busy || !!editing} onClick={() => void action("scan")}>
                {busy === "scan" ? "正在扫描…" : "扫描文件"}
              </button>
              <button
                type="button"
                className={batchMode ? "is-active-toggle" : ""}
                disabled={!!busy || !!editing}
                onClick={() => {
                  setBatchMode(open => !open);
                  setBatchSelected(new Set());
                }}
              >
                {batchMode ? "退出批量管理" : "批量管理"}
              </button>
              {remotes.length > 0 && (
                <>
                  {remotes.length > 1 && (
                    <select
                      aria-label="选择云端 Colab 连接"
                      disabled={!!busy}
                      value={syncRemoteId}
                      onChange={e => setSyncRemoteId(e.target.value)}
                    >
                      {remotes.map(r => (
                        <option key={r.id} value={r.id}>
                          {r.display_name}
                        </option>
                      ))}
                    </select>
                  )}
                  <button
                    type="button"
                    disabled={!!busy || !!editing || !syncRemoteId || syncableCount === 0}
                    onClick={() => void handleBulkCloudSync()}
                  >
                    {busy === "bulk-sync"
                      ? `正在同步云盘 (${syncJob?.completed ?? 0}/${syncJob?.total ?? syncableCount})…`
                      : isFilteredView
                        ? `一键同步当前 ${syncableCount} 项到云盘`
                        : `一键同步全部 ${totalSyncableCount} 项到云盘`}
                  </button>
                </>
              )}
            </div>
            {syncJob && (syncJob.state === "queued" || syncJob.state === "running") && (
              <div className="lora-bulk-sync-progress" role="status">
                <span>{syncJob.message || "正在同步到 Google Drive…"}</span>
                <progress aria-label="云盘同步进度" value={syncJob.progress ?? 0} max={1} />
              </div>
            )}
          </>
        ) : (
          <>
            <p>
              持久化常用的「底模 + 工作流 + 多 LoRA 权重组合」，在 Anima / MOSS 工作台一键套用，也可从画廊成图或 ComfyUI 工作流 JSON 直接提取。
            </p>
            <div className="lora-actions">
              <button type="button" disabled={!!busy} onClick={() => setImportOpen(open => !open)}>
                {importOpen ? "收起工作流导入" : "从 ComfyUI 工作流 JSON 提取"}
              </button>
              <button type="button" disabled={!!busy} onClick={() => setPresetRevision(n => n + 1)}>
                刷新套装
              </button>
            </div>
          </>
        )}
      </header>

      {error && (
        <p role="alert">
          {error}{" "}
          <button onClick={() => (tab === "files" ? setRevision(n => n + 1) : setPresetRevision(n => n + 1))}>
            重新读取
          </button>
        </p>
      )}
      {notice && <p role="status">{notice}</p>}

      {tab === "files" && Boolean(list?.errors?.length) && (
        <div role="alert">
          <strong>下列文件未能收录</strong>
          <ul>
            {list?.errors?.map(item => (
              <li key={item.path}>
                {item.path} · {item.error}
              </li>
            ))}
          </ul>
        </div>
      )}

      {tab === "files" ? (
        <div className="lora-workbench-shell">
          <aside className="lora-workbench-rail" aria-label="分类与筛选">
            <label>
              筛选系列
              <select
                value={family}
                onChange={e => {
                  setFamily(e.target.value);
                  setSubcategory("all");
                }}
              >
                <option value="all">全部系列</option>
                {Object.entries(families).map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
            </label>

            <div className="lora-picker-nav-group">
              <button
                type="button"
                role="tab"
                aria-selected={category === "all"}
                className={category === "all" ? "is-active" : ""}
                onClick={() => {
                  setCategory("all");
                  setSubcategory("all");
                }}
              >
                <span>全部资源</span>
                <small>{familyEntries.length}</small>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={category === "favorite"}
                className={category === "favorite" ? "is-active" : ""}
                onClick={() => {
                  setCategory("favorite");
                  setSubcategory("all");
                }}
              >
                <span>★ 收藏</span>
                <small>{favoriteCount}</small>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={category === "has_cover"}
                className={category === "has_cover" ? "is-active" : ""}
                onClick={() => {
                  setCategory("has_cover");
                  setSubcategory("all");
                }}
              >
                <span>已有封面图</span>
                <small>{withCoverCount}</small>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={category === "no_cover"}
                className={category === "no_cover" ? "is-active" : ""}
                onClick={() => {
                  setCategory("no_cover");
                  setSubcategory("all");
                }}
              >
                <span>待补封面图</span>
                <small>{noCoverCount}</small>
              </button>
            </div>

            <div className="lora-picker-nav-divider">Turbo 兼容性</div>
            <div className="lora-picker-nav-group" role="tablist" aria-label="按 Turbo 兼容性筛选">
              <button
                type="button"
                role="tab"
                aria-selected={turboFilter === "all"}
                className={turboFilter === "all" ? "is-active" : ""}
                onClick={() => setTurboFilter("all")}
              >
                <span>全部兼容度</span>
                <small>{familyEntries.length}</small>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={turboFilter === "good"}
                className={turboFilter === "good" ? "is-active" : ""}
                onClick={() => setTurboFilter("good")}
              >
                <span>Turbo 适用</span>
                <small>{turboCounts.good}</small>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={turboFilter === "caution"}
                className={turboFilter === "caution" ? "is-active" : ""}
                onClick={() => setTurboFilter("caution")}
              >
                <span>推荐 Base/Aesthetic</span>
                <small>{turboCounts.caution}</small>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={turboFilter === "avoid"}
                className={turboFilter === "avoid" ? "is-active" : ""}
                onClick={() => setTurboFilter("avoid")}
              >
                <span>⚠ 不适合 Turbo</span>
                <small>{turboCounts.avoid}</small>
              </button>
            </div>

            <div className="lora-picker-nav-divider">功能分类</div>
            <div className="lora-picker-nav-group" role="tablist" aria-label="按功能分类筛选">
              {loraCategoryOrder
                .filter(cat => categoryCounts[cat] > 0 || category === cat)
                .map(cat => (
                  <button
                    key={cat}
                    type="button"
                    role="tab"
                    aria-selected={category === cat}
                    className={category === cat ? "is-active" : ""}
                    onClick={() => {
                      setCategory(cat);
                      setSubcategory("all");
                    }}
                  >
                    <span>{loraCategories[cat]}</span>
                    <small>{categoryCounts[cat]}</small>
                  </button>
                ))}
            </div>
          </aside>

          <div className="lora-workbench-main">
            <div className="lora-filters">
              <label className="lora-field-grow">
                搜索资源
                <input
                  type="search"
                  placeholder="中文名、画师、子分组、用途、关键词、触发词或路径…"
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                />
              </label>
              <label>
                排序
                <select value={sortBy} onChange={e => setSortBy(e.target.value as typeof sortBy)}>
                  <option value="favorite">收藏优先</option>
                  <option value="name">按名称</option>
                  <option value="size">按文件大小</option>
                  <option value="cover">有封面优先</option>
                </select>
              </label>
              <div className="lora-view-switch" role="group" aria-label="列表视图">
                <button
                  type="button"
                  className={viewMode === "grid" ? "is-active" : ""}
                  onClick={() => setViewMode("grid")}
                >
                  网格
                </button>
                <button
                  type="button"
                  className={viewMode === "list" ? "is-active" : ""}
                  onClick={() => setViewMode("list")}
                >
                  列表
                </button>
              </div>
              <span>{entries?.length ?? 0} 项</span>
            </div>

            {subcategoryCounts.length > 1 && (
              <div className="lora-subcategory-bar" aria-label="按二级子分组筛选">
                <button
                  type="button"
                  className={subcategory === "all" ? "is-active" : ""}
                  onClick={() => setSubcategory("all")}
                >
                  全部细分
                </button>
                {subcategoryCounts.map(([sub, count]) => (
                  <button
                    key={sub}
                    type="button"
                    className={subcategory === sub ? "is-active" : ""}
                    onClick={() => setSubcategory(sub)}
                  >
                    {sub} ({count})
                  </button>
                ))}
              </div>
            )}

            {batchMode && (
              <div className="lora-batch-bar">
                <strong>已选 {batchSelected.size} 项</strong>
                <button
                  type="button"
                  onClick={() => setBatchSelected(new Set((entries || []).map(a => a.sha256)))}
                >
                  全选当前 {entries?.length || 0} 项
                </button>
                <button type="button" onClick={() => setBatchSelected(new Set())}>
                  清空选择
                </button>
                <select
                  aria-label="批量修改分类"
                  value={batchCategory}
                  onChange={e => setBatchCategory(e.target.value as "" | LoraCategory)}
                >
                  <option value="">改为分类…</option>
                  {loraCategoryOrder.map(id => (
                    <option key={id} value={id}>
                      {loraCategories[id]}
                    </option>
                  ))}
                </select>
                <input
                  aria-label="批量修改二级子分组"
                  placeholder="二级子分组（可选）"
                  value={batchSubcategory}
                  onChange={e => setBatchSubcategory(e.target.value)}
                />
                <select
                  aria-label="批量修改 Turbo 兼容"
                  value={batchTurboCompat}
                  onChange={e => setBatchTurboCompat(e.target.value as "" | "good" | "caution" | "avoid")}
                >
                  <option value="">Turbo 兼容…</option>
                  <option value="good">Turbo 适用</option>
                  <option value="caution">推荐 Base/Aesthetic</option>
                  <option value="avoid">⚠ 不适合 Turbo</option>
                </select>
                <button
                  type="button"
                  disabled={!batchSelected.size || (!batchCategory && !batchSubcategory.trim() && !batchTurboCompat) || !!busy}
                  onClick={() => {
                    const patch: Parameters<typeof batchUpdateLibraryLoras>[1] = {};
                    if (batchCategory) patch.category = batchCategory;
                    if (batchSubcategory.trim()) patch.subcategory = batchSubcategory.trim();
                    if (batchTurboCompat) patch.turbo_compat = batchTurboCompat;
                    void handleBatchApply(patch, "修改分类/子分组");
                  }}
                >
                  应用分类
                </button>
                <button
                  type="button"
                  disabled={!batchSelected.size || !!busy}
                  onClick={() => void handleBatchApply({favorite: true}, "批量收藏")}
                >
                  批量收藏
                </button>
                {remotes.length > 0 && (
                  <button
                    type="button"
                    disabled={!batchSelected.size || !!busy || !syncRemoteId}
                    onClick={() => void handleBulkCloudSync([...batchSelected])}
                  >
                    同步选中项到云盘
                  </button>
                )}
              </div>
            )}

            {!list && !error && <p role="status">正在读取本地库…</p>}
            {list && !entries?.length && (
              <p>{list.items.length ? "没有符合筛选条件的资源。" : "文件夹尚未收录 LoRA。添加文件后点击「扫描文件」。"}</p>
            )}

            {Boolean(entries?.length) && (
              <div className={`lora-asset-grid${viewMode === "list" ? " is-list" : ""}`}>
                {entries?.map(asset => {
                  const catLabel = loraCategories[normalizeLoraCategory(asset.category)];
                  const isActive = activeAsset?.id === asset.id;
                  const isChecked = batchSelected.has(asset.sha256);
                  return (
                    <article
                      key={asset.id || asset.relative_path}
                      className={`lora-asset-card${isActive ? " is-active" : ""}${isChecked ? " is-checked" : ""}`}
                      onClick={() => {
                        if (batchMode) {
                          setBatchSelected(prev => {
                            const next = new Set(prev);
                            if (next.has(asset.sha256)) next.delete(asset.sha256);
                            else next.add(asset.sha256);
                            return next;
                          });
                        } else {
                          setSelectedId(asset.id);
                          if (editing && editing !== asset.id) setEditing(null);
                        }
                      }}
                    >
                      {viewMode === "grid" && (
                        <div className="lora-asset-card__media">
                          {asset.cover_thumbnail_url ? (
                            <img loading="lazy" src={asset.cover_thumbnail_url} alt={asset.name} />
                          ) : (
                            <div className="lora-asset-card__placeholder">
                              <span>{catLabel}</span>
                              {asset.subcategory && <small>{asset.subcategory}</small>}
                            </div>
                          )}
                          <span className="lora-asset-card__fam">{families[asset.family]}</span>
                        </div>
                      )}
                      <div className="lora-asset-card__body">
                        <div className="lora-asset-title-row">
                          {batchMode && (
                            <input
                              type="checkbox"
                              aria-label={"选择 " + asset.name}
                              checked={isChecked}
                              onClick={e => e.stopPropagation()}
                              onChange={e => {
                                setBatchSelected(prev => {
                                  const next = new Set(prev);
                                  if (e.target.checked) next.add(asset.sha256);
                                  else next.delete(asset.sha256);
                                  return next;
                                });
                              }}
                            />
                          )}
                          <button
                            type="button"
                            className={`lora-star-btn${asset.favorite ? " is-favorite" : ""}`}
                            aria-label={(asset.favorite ? "取消收藏 " : "收藏 ") + asset.name}
                            disabled={!!busy || !!editing}
                            onClick={e => {
                              e.stopPropagation();
                              void handleToggleFavorite(asset);
                            }}
                          >
                            {asset.favorite ? "★" : "☆"}
                          </button>
                          <h2>{asset.name}</h2>
                        </div>
                        <div className="lora-asset-badges">
                          <span className="lora-cat-badge">{asset.subcategory || catLabel}</span>
                          {asset.turbo_compat && (
                            <span className={`lora-compat-badge is-${asset.turbo_compat}`}>
                              {turboCompatShortLabels[asset.turbo_compat]}
                            </span>
                          )}
                          <small>
                            权重 {asset.weight} · {(asset.size_bytes / 1048576).toFixed(0)} MiB
                          </small>
                        </div>
                        {asset.recommended_models && (
                          <small className="lora-model-tag">适用：{asset.recommended_models}</small>
                        )}
                        {asset.summary && <p className="lora-asset-summary">{asset.summary}</p>}
                        {!asset.valid && <p role="alert">{asset.error || "文件无效"}</p>}
                        <div className="lora-asset-card__foot">
                          <small>
                            {asset.trigger_words.length ? `触发词: ${asset.trigger_words.slice(0, 2).join(", ")}` : "无需触发词"}
                          </small>
                          {asset.valid && (
                            <button
                              type="button"
                              disabled={!!busy}
                              onClick={e => {
                                e.stopPropagation();
                                setSelectedId(asset.id);
                                setEditing(asset.id);
                                setNotice("");
                              }}
                            >
                              编辑资料
                            </button>
                          )}
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>

          <aside className="lora-workbench-inspector" aria-label="LoRA 详情与编辑">
            {activeAsset ? (
              editing === activeAsset.id ? (
                <AssetEditor
                  key={activeAsset.id}
                  asset={activeAsset}
                  profiles={profiles}
                  onCoverChanged={updated => replaceAssetInList(updated)}
                  onSaved={() => {
                    setEditing(null);
                    setRevision(n => n + 1);
                    setNotice("资料已保存。");
                  }}
                  onClose={() => setEditing(null)}
                />
              ) : (
                <div className="lora-inspector-card">
                  {activeAsset.cover_thumbnail_url ? (
                    <img
                      className="lora-inspector-cover"
                      src={activeAsset.cover_thumbnail_url}
                      alt={activeAsset.name}
                    />
                  ) : (
                    <div className="lora-inspector-placeholder">
                      <span>{loraCategories[normalizeLoraCategory(activeAsset.category)]}</span>
                      <small>可在「编辑资料」上传封面，或在画廊详情里一键设为封面</small>
                    </div>
                  )}
                  <div className="lora-asset-title-row">
                    <h2>{activeAsset.name}</h2>
                    <span className="lora-cat-badge">
                      {loraCategories[normalizeLoraCategory(activeAsset.category)]}
                      {activeAsset.subcategory ? ` / ${activeAsset.subcategory}` : ""}
                    </span>
                  </div>
                  <small>
                    {families[activeAsset.family]} · {activeAsset.present ? "本地文件已找到" : "本地文件缺失"} ·{" "}
                    {(activeAsset.size_bytes / 1048576).toFixed(1)} MiB
                  </small>
                  <small>{activeAsset.relative_path}</small>
                  {activeAsset.summary && <p className="lora-asset-summary">{activeAsset.summary}</p>}
                  <div className="lora-picker-detail__block">
                    <strong>适用模型与 Turbo 兼容</strong>
                    <p>
                      {activeAsset.recommended_models || families[activeAsset.family]}
                      {activeAsset.turbo_compat && (
                        <>
                          {" "}
                          <span className={`lora-compat-badge is-${activeAsset.turbo_compat}`}>
                            {turboCompatLabels[activeAsset.turbo_compat]}
                          </span>
                        </>
                      )}
                    </p>
                  </div>
                  <div className="lora-picker-detail__block">
                    <strong>默认权重与建议</strong>
                    <p>
                      默认 {activeAsset.weight}
                      {activeAsset.weight_hint ? ` · ${activeAsset.weight_hint}` : ""}
                    </p>
                  </div>
                  <div className="lora-picker-detail__block">
                    <strong>触发词</strong>
                    <p>{activeAsset.trigger_words.length ? activeAsset.trigger_words.join("、") : "无需触发词"}</p>
                  </div>
                  {activeAsset.conflict_group && (
                    <div className="lora-picker-detail__block">
                      <strong>互斥 / 叠用提醒组</strong>
                      <p>{conflictGroupLabels[activeAsset.conflict_group] || activeAsset.conflict_group}</p>
                    </div>
                  )}
                  {Boolean(activeAsset.tags?.length) && (
                    <div className="lora-preset-tags">
                      {activeAsset.tags?.map(tag => (
                        <span key={tag}>#{tag}</span>
                      ))}
                    </div>
                  )}
                  {activeAsset.notes && (
                    <div className="lora-picker-detail__block">
                      <strong>详细用法与避坑备注</strong>
                      <p className="lora-guide-notes">{activeAsset.notes}</p>
                    </div>
                  )}
                  <div className="lora-actions">
                    {activeAsset.valid && (
                      <button
                        type="button"
                        disabled={!!busy}
                        onClick={() => {
                          setEditing(activeAsset.id);
                          setNotice("");
                        }}
                      >
                        编辑此项资料
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={!!busy}
                      onClick={() => void handleRemoveAsset(activeAsset)}
                    >
                      {activeAsset.present ? "移除记录" : "清理失效记录"}
                    </button>
                  </div>
                </div>
              )
            ) : (
              <p className="lora-picker-empty">点击左侧任意 LoRA 查看完整资料、上传封面图或编辑备注。</p>
            )}
          </aside>
        </div>
      ) : (
        <>
          {importOpen && (
            <article className="lora-import-panel">
              <h2>从 ComfyUI 工作流 JSON 提取 LoRA 套装</h2>
              <label>
                套装名称
                <input
                  maxLength={120}
                  placeholder="例如：Anima 厚涂组合"
                  value={importName}
                  onChange={e => setImportName(e.target.value)}
                />
              </label>
              <label>
                模型系列
                <select value={importFamily} onChange={e => setImportFamily(e.target.value as LoraFamily)}>
                  {Object.entries(families).map(([id, label]) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                ComfyUI API 工作流 JSON
                <textarea
                  rows={6}
                  placeholder='粘贴导出的 API 格式 JSON（自动识别所有 LoraLoader / LoraLoaderModelOnly 节点）'
                  value={importJson}
                  onChange={e => setImportJson(e.target.value)}
                />
              </label>
              <div className="lora-actions">
                <button
                  type="button"
                  disabled={busy === "import-workflow" || !importName.trim() || !importJson.trim()}
                  onClick={() => void handleImportWorkflow()}
                >
                  {busy === "import-workflow" ? "正在提取…" : "提取并保存套装"}
                </button>
                <button type="button" onClick={() => setImportOpen(false)}>
                  取消
                </button>
              </div>
            </article>
          )}
          <div className="lora-filters">
            <label className="lora-field-grow">
              搜索套装
              <input
                type="search"
                placeholder="套装名称、备注或包含的 LoRA…"
                value={query}
                onChange={e => setQuery(e.target.value)}
              />
            </label>
            <label>
              筛选系列
              <select value={family} onChange={e => setFamily(e.target.value)}>
                <option value="all">全部系列</option>
                {Object.entries(families).map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <span>{filteredPresets?.length ?? 0} 项</span>
          </div>
          {!presets && !error && <p role="status">正在读取效果套装…</p>}
          {presets && !filteredPresets?.length && (
            <p>
              {presets.length
                ? "没有符合筛选条件的效果套装。"
                : "还没有保存的 LoRA 效果套装。你可以在工作台选好 LoRA 后点击「存为套装」，或在画廊图片详情里一键提取。"}
            </p>
          )}
          <div className="lora-preset-grid">
            {filteredPresets?.map(preset => (
              <article className="lora-preset-card" key={preset.id}>
                {preset.cover_thumbnail_url && (
                  <img className="lora-preset-card-cover" src={preset.cover_thumbnail_url} alt={preset.name} />
                )}
                <div className="lora-preset-card-body">
                  <div>
                    <h2>{preset.name}</h2>
                    <small>
                      {families[preset.family]}
                      {preset.model_profile_id ? ` · ${preset.model_profile_id}` : ""}
                      {preset.workflow_profile_id ? ` · ${preset.workflow_profile_id}` : ""}
                    </small>
                  </div>
                  {preset.missing_count > 0 && (
                    <p role="alert">有 {preset.missing_count} 个关联 LoRA 本地缺失（云端有 Drive 缓存时仍可尝试恢复）。</p>
                  )}
                  <div className="lora-preset-tags">
                    {preset.loras.map((item, idx) => (
                      <span
                        key={item.sha256 || `${item.logical_id}-${idx}`}
                        className={item.present === false ? "is-missing" : ""}
                      >
                        {idx + 1}. {item.display_name || item.file_name} · {item.weight}
                      </span>
                    ))}
                  </div>
                  {preset.notes && <p className="lora-preset-notes">{preset.notes}</p>}
                  {editingPreset === preset.id ? (
                    <PresetEditor
                      preset={preset}
                      onSaved={() => {
                        setEditingPreset(null);
                        setPresetRevision(n => n + 1);
                        setNotice("效果套装已更新。");
                      }}
                      onClose={() => setEditingPreset(null)}
                    />
                  ) : (
                    <div className="lora-actions">
                      <button
                        type="button"
                        disabled={!!editingPreset || !!busy}
                        onClick={() => setEditingPreset(preset.id)}
                      >
                        编辑套装
                      </button>
                      <button
                        type="button"
                        disabled={!!editingPreset || !!busy}
                        onClick={() => void handleDeletePreset(preset)}
                      >
                        删除套装
                      </button>
                    </div>
                  )}
                </div>
              </article>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
