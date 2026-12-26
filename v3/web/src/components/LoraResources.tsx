import {useEffect, useMemo, useRef, useState} from "react";
import {createPortal} from "react-dom";
import {Link} from "react-router-dom";
import {apiRequest} from "../lib/api";
import {
  LORA_MAX_WEIGHT,
  LORA_MIN_WEIGHT,
  conflictGroupLabels,
  createLoraPreset,
  evaluateLoraStackWarnings,
  libraryPath,
  libraryRequirement,
  listLoraPresets,
  loraCategories,
  loraCategoryOrder,
  loraSearchText,
  normalizeLoraCategory,
  presetRequirement,
  readAutoInjectLoraTriggers,
  readRecentLoras,
  recordRecentLora,
  turboCompatLabels,
  turboCompatShortLabels,
  updateLibraryLora,
  writeAutoInjectLoraTriggers,
  type LibraryListing,
  type LibraryLora,
  type LoraCategory,
  type LoraFamily,
  type LoraPreparation,
  type LoraPreset,
} from "../lib/loraLibrary";
import type {GenerationTarget, RequirementLora} from "../lib/types";
import "./loraLibrary.css";

interface Props {
  items: RequirementLora[];
  onChange: (items: RequirementLora[]) => void;
  model: string;
  family: LoraFamily;
  preparation: LoraPreparation;
  target?: GenerationTarget;
  frozen?: boolean;
  disabled?: boolean;
  onEditSnapshot?: () => void;
}

function sliderBoundsFor(asset?: LibraryLora): {min: number; max: number} {
  const hint = asset?.weight_hint || "";
  const isBidirectional =
    normalizeLoraCategory(asset?.category) === "slider" ||
    hint.includes("负=") ||
    hint.includes("负值") ||
    hint.includes("-2") ||
    hint.includes("-3");
  if (hint.includes("+5") || hint.includes("5.0")) return {min: -3, max: 5};
  if (hint.includes("-3") || hint.includes("+3")) return {min: -3, max: 3};
  if (isBidirectional) return {min: -2, max: 2};
  if (hint.includes("2.5") || hint.includes("2.0") || (asset?.weight ?? 0) > 1.5) return {min: 0, max: 2.5};
  return {min: 0, max: 1.5};
}

function WeightInput({value, onChange}: {value: number; onChange: (value: number) => void}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => {
    setDraft(current => {
      const parsed = Number(current);
      return current !== "" && !Number.isNaN(parsed) && Math.abs(parsed - value) < 1e-6 ? current : String(value);
    });
  }, [value]);
  return (
    <input
      type="number"
      min={LORA_MIN_WEIGHT}
      max={LORA_MAX_WEIGHT}
      step="0.05"
      value={draft}
      onChange={event => {
        const raw = event.target.value;
        setDraft(raw);
        if (raw === "" || raw === "-" || raw === "." || raw === "-.") return;
        const parsed = Number(raw);
        if (!Number.isNaN(parsed) && parsed >= LORA_MIN_WEIGHT && parsed <= LORA_MAX_WEIGHT) onChange(parsed);
      }}
      onBlur={() => {
        const parsed = Number(draft);
        if (draft.trim() === "" || Number.isNaN(parsed)) {
          setDraft(String(value));
        } else {
          const clamped = Math.max(LORA_MIN_WEIGHT, Math.min(LORA_MAX_WEIGHT, parsed));
          setDraft(String(clamped));
          if (clamped !== value) onChange(clamped);
        }
      }}
    />
  );
}

export function LoraResources({
  items,
  onChange,
  model,
  family,
  preparation,
  target,
  frozen,
  disabled,
  onEditSnapshot,
}: Props) {
  const [picker, setPicker] = useState(false);
  const [presetPicker, setPresetPicker] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveName, setSaveName] = useState("");
  const [saveNotes, setSaveNotes] = useState("");
  const [saveBusy, setSaveBusy] = useState(false);
  const [search, setSearch] = useState("");
  const [categoryTab, setCategoryTab] = useState<"all" | "favorite" | "recent" | "selected" | LoraCategory>("all");
  const [subcategoryFilter, setSubcategoryFilter] = useState<string>("all");
  const [onlyNoTrigger, setOnlyNoTrigger] = useState(false);
  const [onlyWithCover, setOnlyWithCover] = useState(false);
  const [hideAvoidTurbo, setHideAvoidTurbo] = useState(false);
  const [autoInjectTriggers, setAutoInjectTriggers] = useState<boolean>(readAutoInjectLoraTriggers);
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const [previewSha, setPreviewSha] = useState<string | null>(null);
  const [recent, setRecent] = useState<string[]>(readRecentLoras);
  const [favoriteBusy, setFavoriteBusy] = useState("");
  const [epoch, setEpoch] = useState(0);
  const [presetEpoch, setPresetEpoch] = useState(0);
  const [assets, setAssets] = useState<LibraryLora[]>([]);
  const [presets, setPresets] = useState<LoraPreset[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [presetsLoading, setPresetsLoading] = useState(false);
  const [copyNotice, setCopyNotice] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const lookup = picker || items.some(item => item.sha256);

  useEffect(() => {
    if (!lookup) return;
    const controller = new AbortController();
    setError("");
    setLoading(true);
    void apiRequest<LibraryListing>(libraryPath, {signal: controller.signal})
      .then(list => {
        if (!controller.signal.aborted) setAssets(list.items);
      })
      .catch(e => {
        if (!controller.signal.aborted) setError((e as Error).message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [lookup, epoch]);

  useEffect(() => {
    if (!presetPicker) return;
    const controller = new AbortController();
    setPresetsLoading(true);
    void listLoraPresets(controller.signal)
      .then(list => {
        if (!controller.signal.aborted) setPresets(list.items);
      })
      .catch(e => {
        if (!controller.signal.aborted) setError((e as Error).message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setPresetsLoading(false);
      });
    return () => controller.abort();
  }, [presetPicker, presetEpoch]);

  useEffect(() => {
    if (!picker) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setPicker(false);
      }
    };
    window.addEventListener("keydown", onKey);
    const timer = window.setTimeout(() => searchInputRef.current?.focus(), 20);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.clearTimeout(timer);
    };
  }, [picker]);

  const fixed = target?.lora_extension_supported === false || (target?.lora_extension_supported == null && target?.workflow_origin === "user");
  const ordered = !fixed && !frozen;
  const isTurboModel = model.toLowerCase().includes("turbo");
  const requiresExplicitModelScope = model === "anima_2_9b_preview_v1" || model === "miaomiao_harem_anima_2_9b_beta_1_1";
  const selectedShaSet = useMemo(() => new Set(items.map(r => r.sha256).filter(Boolean) as string[]), [items]);

  const compatibleAssets = useMemo(
    () =>
      assets.filter(
        a =>
          a.valid &&
          a.family === family &&
          (requiresExplicitModelScope ? a.model_profiles.includes(model) : !a.model_profiles.length || a.model_profiles.includes(model)),
      ),
    [assets, family, model, requiresExplicitModelScope],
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
    for (const item of compatibleAssets) {
      counts[normalizeLoraCategory(item.category)] += 1;
    }
    return counts;
  }, [compatibleAssets]);

  const favoriteCount = useMemo(() => compatibleAssets.filter(a => a.favorite).length, [compatibleAssets]);
  const recentCount = useMemo(() => compatibleAssets.filter(a => recent.includes(a.sha256)).length, [compatibleAssets, recent]);
  const selectedCompatCount = useMemo(
    () => compatibleAssets.filter(a => selectedShaSet.has(a.sha256)).length,
    [compatibleAssets, selectedShaSet],
  );
  const visibleCategories = useMemo(
    () => loraCategoryOrder.filter(cat => categoryCounts[cat] > 0 || categoryTab === cat),
    [categoryCounts, categoryTab],
  );

  const subcategoryCounts = useMemo(() => {
    if (categoryTab === "all" || categoryTab === "favorite" || categoryTab === "recent" || categoryTab === "selected") {
      return [] as Array<[string, number]>;
    }
    const map = new Map<string, number>();
    for (const item of compatibleAssets) {
      if (normalizeLoraCategory(item.category) !== categoryTab) continue;
      const sub = (item.subcategory || "").trim() || "未细分";
      map.set(sub, (map.get(sub) || 0) + 1);
    }
    return [...map.entries()].sort((a, b) => b[1] - a[1]);
  }, [compatibleAssets, categoryTab]);

  const normalizedSearch = search.trim().toLowerCase();
  const choices = useMemo(
    () =>
      compatibleAssets
        .filter(a => {
          if (categoryTab === "favorite" && !a.favorite) return false;
          if (categoryTab === "recent" && !recent.includes(a.sha256)) return false;
          if (categoryTab === "selected" && !selectedShaSet.has(a.sha256)) return false;
          if (
            categoryTab !== "all" &&
            categoryTab !== "favorite" &&
            categoryTab !== "recent" &&
            categoryTab !== "selected"
          ) {
            if (normalizeLoraCategory(a.category) !== categoryTab) return false;
            if (subcategoryFilter !== "all") {
              const sub = (a.subcategory || "").trim() || "未细分";
              if (sub !== subcategoryFilter) return false;
            }
          }
          if (onlyNoTrigger && a.trigger_words.length > 0) return false;
          if (onlyWithCover && !a.cover_thumbnail_url) return false;
          if (hideAvoidTurbo && a.turbo_compat === "avoid") return false;
          return !normalizedSearch || loraSearchText(a).includes(normalizedSearch);
        })
        .sort((a, b) => {
          const favDiff = Number(Boolean(b.favorite)) - Number(Boolean(a.favorite));
          if (favDiff !== 0) return favDiff;
          const recentA = recent.indexOf(a.sha256);
          const recentB = recent.indexOf(b.sha256);
          const rankA = recentA === -1 ? 999 : recentA;
          const rankB = recentB === -1 ? 999 : recentB;
          if (rankA !== rankB) return rankA - rankB;
          const catDiff =
            loraCategoryOrder.indexOf(normalizeLoraCategory(a.category)) -
            loraCategoryOrder.indexOf(normalizeLoraCategory(b.category));
          if (catDiff !== 0) return catDiff;
          return a.name.localeCompare(b.name, "zh-Hans-CN");
        }),
    [compatibleAssets, categoryTab, subcategoryFilter, onlyNoTrigger, onlyWithCover, hideAvoidTurbo, normalizedSearch, recent, selectedShaSet],
  );

  const activeAutoTriggers = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const item of items) {
      if (item.enabled === false) continue;
      for (const word of item.trigger_words || []) {
        const cleaned = word.trim();
        if (!cleaned) continue;
        const key = cleaned.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          list.push(cleaned);
        }
      }
    }
    return list;
  }, [items]);

  const previewAsset = useMemo(
    () => choices.find(a => a.sha256 === previewSha) || choices[0] || null,
    [choices, previewSha],
  );

  const stackWarnings = useMemo(() => evaluateLoraStackWarnings(items, assets, model), [items, assets, model]);
  const matchingPresets = presets.filter(p => p.family === family || p.family === "unknown");

  function findReplaceTarget(candidate: LibraryLora): {index: number; asset: LibraryLora} | null {
    const candCat = normalizeLoraCategory(candidate.category);
    const candConflict = candidate.conflict_group || "";
    for (let idx = items.length - 1; idx >= 0; idx -= 1) {
      const existing = items[idx];
      if (!existing.sha256 || existing.sha256 === candidate.sha256 || existing.enabled === false) continue;
      const existingAsset = assets.find(a => a.sha256 === existing.sha256);
      if (!existingAsset) continue;
      if (candConflict && existingAsset.conflict_group === candConflict) {
        return {index: idx, asset: existingAsset};
      }
      if (candCat === "style" && normalizeLoraCategory(existingAsset.category) === "style") {
        return {index: idx, asset: existingAsset};
      }
    }
    return null;
  }

  function addAsset(asset: LibraryLora) {
    if (items.length >= 16 || selectedShaSet.has(asset.sha256)) return;
    onChange([...items, libraryRequirement(asset)]);
    setRecent(recordRecentLora(asset.sha256));
  }

  function replaceWithAsset(asset: LibraryLora, replaceIndex: number) {
    if (selectedShaSet.has(asset.sha256)) return;
    const next = [...items];
    next[replaceIndex] = libraryRequirement(asset);
    onChange(next);
    setRecent(recordRecentLora(asset.sha256));
  }

  async function toggleFavorite(asset: LibraryLora) {
    if (favoriteBusy) return;
    const nextFav = !asset.favorite;
    setFavoriteBusy(asset.sha256);
    setAssets(prev => prev.map(row => (row.sha256 === asset.sha256 ? {...row, favorite: nextFav} : row)));
    try {
      const updated = await updateLibraryLora(asset.sha256, {favorite: nextFav});
      setAssets(prev => prev.map(row => (row.sha256 === asset.sha256 ? updated : row)));
    } catch (e) {
      setAssets(prev => prev.map(row => (row.sha256 === asset.sha256 ? {...row, favorite: asset.favorite} : row)));
      setError((e as Error).message);
    } finally {
      setFavoriteBusy("");
    }
  }

  function edit(index: number, patch: Partial<RequirementLora>) {
    onChange(items.map((item, i) => (i === index ? {...item, ...patch} : item)));
  }

  function move(index: number, to: number) {
    const next = [...items];
    next.splice(to, 0, next.splice(index, 1)[0]);
    onChange(next);
  }

  function applyPreset(preset: LoraPreset, mode: "replace" | "append") {
    const incoming = preset.loras.map(presetRequirement);
    if (mode === "replace") {
      onChange(incoming.slice(0, 16));
      setCopyNotice(`已套用套装「${preset.name}」（${incoming.length} 项 LoRA）。`);
    } else {
      const existingIds = new Set(items.map(item => item.sha256 || item.logical_id));
      const additions = incoming.filter(item => !existingIds.has(item.sha256 || item.logical_id));
      onChange([...items, ...additions].slice(0, 16));
      setCopyNotice(`已叠加套装「${preset.name}」（新增 ${additions.length} 项 LoRA）。`);
    }
    setPresetPicker(false);
  }

  async function saveCurrentAsPreset() {
    if (!saveName.trim() || !items.length || saveBusy) return;
    setSaveBusy(true);
    setError("");
    try {
      const created = await createLoraPreset({
        name: saveName.trim(),
        family,
        model_profile_id: model,
        workflow_profile_id: target?.workflow_profile_id || "",
        loras: items.map(item => ({
          logical_id: item.logical_id,
          sha256: item.sha256 ?? null,
          file_name: item.file_name,
          weight: item.weight,
          clip_weight: item.clip_weight ?? null,
          enabled: item.enabled !== false,
          trigger_words: item.trigger_words.map(w => w.trim()).filter(Boolean),
        })),
        notes: saveNotes.trim(),
      });
      setSaveOpen(false);
      setSaveName("");
      setSaveNotes("");
      setPresetEpoch(n => n + 1);
      setCopyNotice(`已保存套装「${created.name}」。`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaveBusy(false);
    }
  }

  const modalContent = picker ? (
    <div
      className="lora-picker-backdrop"
      role="presentation"
      onClick={event => {
        if (event.target === event.currentTarget) setPicker(false);
      }}
    >
      <div
        className="lora-picker-modal"
        role="dialog"
        aria-modal="true"
        aria-label="选择 LoRA"
      >
        <header className="lora-picker-modal__header">
          <div className="lora-picker-modal__title">
            <h3>适用于当前模型的 LoRA</h3>
            <span className="lora-picker-modal__badge">
              {choices.length} / {compatibleAssets.length} 项
            </span>
            <span className="lora-picker-modal__badge is-selected">
              已选 {items.filter(r => r.enabled !== false).length} / 16
            </span>
          </div>
          <div className="lora-picker-modal__header-actions">
            <button type="button" disabled={loading} onClick={() => setEpoch(n => n + 1)}>
              刷新列表
            </button>
            <Link to="/loras" onClick={() => setPicker(false)}>
              管理 LoRA 库
            </Link>
            <button type="button" className="lora-picker-done-btn" onClick={() => setPicker(false)}>
              完成
            </button>
          </div>
        </header>

        <div className="lora-picker-modal__body">
          <aside className="lora-picker-sidebar" aria-label="LoRA 分类导航">
            <div className="lora-picker-nav-group">
              <button
                type="button"
                role="tab"
                aria-selected={categoryTab === "all"}
                className={categoryTab === "all" ? "is-active" : ""}
                onClick={() => {
                  setCategoryTab("all");
                  setSubcategoryFilter("all");
                }}
              >
                <span>全部可用</span>
                <small>{compatibleAssets.length}</small>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={categoryTab === "favorite"}
                className={categoryTab === "favorite" ? "is-active" : ""}
                onClick={() => {
                  setCategoryTab("favorite");
                  setSubcategoryFilter("all");
                }}
              >
                <span>★ 我的收藏</span>
                <small>{favoriteCount}</small>
              </button>
              {recentCount > 0 && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={categoryTab === "recent"}
                  className={categoryTab === "recent" ? "is-active" : ""}
                  onClick={() => {
                    setCategoryTab("recent");
                    setSubcategoryFilter("all");
                  }}
                >
                  <span>最近使用</span>
                  <small>{recentCount}</small>
                </button>
              )}
              {selectedCompatCount > 0 && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={categoryTab === "selected"}
                  className={categoryTab === "selected" ? "is-active" : ""}
                  onClick={() => {
                    setCategoryTab("selected");
                    setSubcategoryFilter("all");
                  }}
                >
                  <span>当前已选</span>
                  <small>{selectedCompatCount}</small>
                </button>
              )}
            </div>

            <div className="lora-picker-nav-divider">功能分类</div>
            <div className="lora-picker-nav-group" role="tablist" aria-label="按功能分类筛选 LoRA">
              {visibleCategories.map(cat => (
                <button
                  key={cat}
                  type="button"
                  role="tab"
                  aria-selected={categoryTab === cat}
                  className={categoryTab === cat ? "is-active" : ""}
                  onClick={() => {
                    setCategoryTab(cat);
                    setSubcategoryFilter("all");
                  }}
                >
                  <span>{loraCategories[cat]}</span>
                  <small>{categoryCounts[cat]}</small>
                </button>
              ))}
            </div>
          </aside>

          <main className="lora-picker-main">
            <div className="lora-picker-toolbar">
              <input
                ref={searchInputRef}
                type="search"
                aria-label="搜索 LoRA"
                placeholder="搜中文名、画师、子分类、作用、关键词、触发词或文件名…"
                value={search}
                onChange={e => setSearch(e.target.value)}
              />
              <label className="lora-picker-check">
                <input
                  type="checkbox"
                  checked={onlyNoTrigger}
                  onChange={e => setOnlyNoTrigger(e.target.checked)}
                />
                无需触发词
              </label>
              <label className="lora-picker-check">
                <input
                  type="checkbox"
                  checked={onlyWithCover}
                  onChange={e => setOnlyWithCover(e.target.checked)}
                />
                仅带封面
              </label>
              {family === "anima" && (
                <label className="lora-picker-check" title="隐藏不适合 Turbo 快模的 LoRA（如 LoKr+DoRA 或作者标注禁 Turbo 项）">
                  <input
                    type="checkbox"
                    checked={hideAvoidTurbo}
                    onChange={e => setHideAvoidTurbo(e.target.checked)}
                  />
                  隐藏不适合 Turbo
                </label>
              )}
              <div className="lora-view-switch" role="group" aria-label="视图切换">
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
            </div>

            {subcategoryCounts.length > 1 && (
              <div className="lora-subcategory-bar" aria-label="按子分组筛选">
                <button
                  type="button"
                  className={subcategoryFilter === "all" ? "is-active" : ""}
                  onClick={() => setSubcategoryFilter("all")}
                >
                  全部细分
                </button>
                {subcategoryCounts.map(([sub, count]) => (
                  <button
                    key={sub}
                    type="button"
                    className={subcategoryFilter === sub ? "is-active" : ""}
                    onClick={() => setSubcategoryFilter(sub)}
                  >
                    {sub} ({count})
                  </button>
                ))}
              </div>
            )}

            {loading && <p role="status">正在读取资料…</p>}
            {error && <p role="alert">{error}</p>}
            {!loading && !error && !choices.length && (
              <p className="lora-picker-empty">
                {compatibleAssets.length > 0
                  ? "当前分类或关键词下没有匹配的 LoRA，试试切换分类或清空搜索。"
                  : requiresExplicitModelScope
                    ? "Anima 2.9B 为 40 层扩展结构，旧版 28 层 LoRA 不会自动显示；请先在 LoRA 库中显式勾选适用 Anima 2.9B。"
                    : "还没有匹配的资源。请先在库中扫描文件并确认模型分类。"}
              </p>
            )}

            {choices.length > 0 && (
              <div className="lora-picker-scroll">
                <div className={`lora-picker-grid${viewMode === "list" ? " is-list" : ""}`}>
                  {choices.map(asset => {
                    const selectedAlready = selectedShaSet.has(asset.sha256);
                    const isPreviewing = previewAsset?.sha256 === asset.sha256;
                    const catLabel = loraCategories[normalizeLoraCategory(asset.category)];
                    const isRecent = recent.includes(asset.sha256);
                    return (
                      <div
                        key={asset.sha256}
                        className={`lora-picker-card${selectedAlready ? " is-selected" : ""}${isPreviewing ? " is-previewing" : ""}`}
                        onClick={() => setPreviewSha(asset.sha256)}
                      >
                        {viewMode === "grid" && asset.cover_thumbnail_url && (
                          <div className="lora-picker-card__cover">
                            <img loading="lazy" decoding="async" src={asset.cover_thumbnail_url} alt={asset.name} />
                          </div>
                        )}
                        <div className="lora-picker-card__body">
                          <div className="lora-choice-top">
                            {viewMode === "list" && asset.cover_thumbnail_url && (
                              <img
                                className="lora-list-thumb"
                                loading="lazy"
                                decoding="async"
                                src={asset.cover_thumbnail_url}
                                alt=""
                              />
                            )}
                            <button
                              type="button"
                              className={`lora-star-btn${asset.favorite ? " is-favorite" : ""}`}
                              aria-label={(asset.favorite ? "取消收藏 " : "收藏 ") + asset.name}
                              title={asset.favorite ? "取消收藏" : "收藏置顶"}
                              disabled={favoriteBusy === asset.sha256}
                              onClick={e => {
                                e.stopPropagation();
                                void toggleFavorite(asset);
                              }}
                            >
                              {asset.favorite ? "★" : "☆"}
                            </button>
                            <div className="lora-choice-title">
                              <strong>{asset.name}</strong>
                              <span className="lora-cat-badge">{asset.subcategory || catLabel}</span>
                              {asset.turbo_compat && (
                                <span className={`lora-compat-badge is-${asset.turbo_compat}`}>
                                  {turboCompatShortLabels[asset.turbo_compat]}
                                </span>
                              )}
                              {isRecent && <span className="lora-recent-badge">最近</span>}
                            </div>
                            <button
                              type="button"
                              className="lora-add-btn"
                              aria-label={"添加 " + asset.name}
                              disabled={items.length >= 16 || selectedAlready}
                              onClick={e => {
                                e.stopPropagation();
                                addAsset(asset);
                              }}
                            >
                              {selectedAlready ? "已选" : "添加"}
                            </button>
                          </div>
                          {asset.recommended_models && (
                            <small className="lora-model-tag">适用：{asset.recommended_models}</small>
                          )}
                          {asset.summary && <p className="lora-choice-summary">{asset.summary}</p>}
                          <small className="lora-choice-meta">
                            默认 {asset.weight}
                            {asset.weight_hint ? ` · ${asset.weight_hint}` : ""}
                            {!asset.present ? " · 本地缺失" : ""}
                          </small>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </main>

          <aside className="lora-picker-detail" aria-label="LoRA 详情预览">
            {previewAsset ? (
              (() => {
                const selectedAlready = selectedShaSet.has(previewAsset.sha256);
                const replaceTarget = !selectedAlready ? findReplaceTarget(previewAsset) : null;
                return (
                  <div className="lora-picker-detail__inner">
                    {previewAsset.cover_thumbnail_url ? (
                      <img
                        className="lora-picker-detail__cover"
                        src={previewAsset.cover_thumbnail_url}
                        alt={previewAsset.name}
                      />
                    ) : (
                      <div className="lora-picker-detail__placeholder">
                        <span>{loraCategories[normalizeLoraCategory(previewAsset.category)]}</span>
                        {previewAsset.subcategory && <small>{previewAsset.subcategory}</small>}
                      </div>
                    )}
                    <h4>{previewAsset.name}</h4>
                    <small className="lora-picker-detail__sub">
                      {loraCategories[normalizeLoraCategory(previewAsset.category)]}
                      {previewAsset.subcategory ? ` / ${previewAsset.subcategory}` : ""} ·{" "}
                      {(previewAsset.size_bytes / 1048576).toFixed(1)} MiB
                    </small>
                    {previewAsset.summary && <p className="lora-picker-detail__summary">{previewAsset.summary}</p>}
                    {(previewAsset.recommended_models || previewAsset.turbo_compat) && (
                      <div className="lora-picker-detail__block">
                        <strong>适用模型与 Turbo 兼容</strong>
                        <p>
                          {previewAsset.recommended_models || "未单独标注"}
                          {previewAsset.turbo_compat && (
                            <>
                              {" "}
                              <span className={`lora-compat-badge is-${previewAsset.turbo_compat}`}>
                                {turboCompatLabels[previewAsset.turbo_compat]}
                              </span>
                            </>
                          )}
                        </p>
                        {isTurboModel && previewAsset.turbo_compat === "avoid" && (
                          <p className="lora-compat-warn-text">
                            当前工作台为 Turbo 快模，此 LoRA 不适合 Turbo，建议切回 Anima Aesthetic v1.1 或 Base v1（30 步 CFG 4）。
                          </p>
                        )}
                      </div>
                    )}
                    <div className="lora-picker-detail__block">
                      <strong>推荐权重</strong>
                      <p>
                        默认 {previewAsset.weight}
                        {previewAsset.weight_hint ? ` · ${previewAsset.weight_hint}` : ""}
                      </p>
                    </div>
                    <div className="lora-picker-detail__block">
                      <strong>触发词</strong>
                      <p>
                        {previewAsset.trigger_words.length
                          ? previewAsset.trigger_words.join(", ")
                          : "无需触发词（直接启用即可）"}
                      </p>
                    </div>
                    {previewAsset.conflict_group && (
                      <div className="lora-picker-detail__block">
                        <strong>叠用提示</strong>
                        <p>{conflictGroupLabels[previewAsset.conflict_group] || previewAsset.conflict_group}</p>
                      </div>
                    )}
                    {previewAsset.notes && (
                      <div className="lora-picker-detail__block">
                        <strong>详细用法与避坑</strong>
                        <p className="lora-guide-notes">{previewAsset.notes}</p>
                      </div>
                    )}
                    {Boolean(previewAsset.tags?.length) && (
                      <div className="lora-preset-tags">
                        {previewAsset.tags?.map(tag => (
                          <span key={tag}>#{tag}</span>
                        ))}
                      </div>
                    )}
                    <small className="lora-picker-detail__path">{previewAsset.relative_path}</small>
                    <div className="lora-picker-detail__actions">
                      {selectedAlready ? (
                        <button
                          type="button"
                          onClick={() => onChange(items.filter(r => r.sha256 !== previewAsset.sha256))}
                        >
                          从已选移除
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="lora-picker-done-btn"
                            disabled={items.length >= 16}
                            onClick={() => addAsset(previewAsset)}
                          >
                            添加到工作台
                          </button>
                          {replaceTarget && (
                            <button
                              type="button"
                              onClick={() => replaceWithAsset(previewAsset, replaceTarget.index)}
                            >
                              替换「{replaceTarget.asset.name.slice(0, 14)}」
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                );
              })()
            ) : (
              <p className="lora-picker-empty">点击左侧任意 LoRA 查看完整说明与避坑提示。</p>
            )}
          </aside>
        </div>
      </div>
    </div>
  ) : null;

  return (
    <section className="lora-resources" aria-label="LoRA 资源">
      {frozen && (
        <div className="lora-snapshot">
          <p>当前使用历史工作流快照，保留当时的资源与顺序。</p>
          <button type="button" disabled={disabled || !onEditSnapshot} onClick={onEditSnapshot}>
            切换模板并编辑 LoRA
          </button>
          {!onEditSnapshot && <small>当前模型没有可用的兼容模板。请在工作流中配置后再试。</small>}
        </div>
      )}
      <fieldset className="lora-selection" disabled={disabled || frozen}>
        <legend>已选 LoRA · {items.filter(r => r.enabled !== false).length} 项启用</legend>
        {fixed && (
          <p>
            此工作流使用固定插槽。实际加载顺序：{target?.lora_slot_order?.join(" → ") || "未声明可用插槽"}。
          </p>
        )}
        <div className="lora-actions lora-preset-toolbar">
          <button
            type="button"
            aria-expanded={presetPicker}
            onClick={() => {
              setPresetPicker(open => !open);
              setSaveOpen(false);
            }}
          >
            应用效果套装
          </button>
          {items.length > 0 && (
            <button
              type="button"
              aria-expanded={saveOpen}
              onClick={() => {
                setSaveOpen(open => !open);
                setPresetPicker(false);
              }}
            >
              存为套装
            </button>
          )}
        </div>
        {presetPicker && (
          <div className="lora-choices lora-preset-picker">
            <strong>选择已保存的 LoRA 效果套装</strong>
            {presetsLoading && <p role="status">正在读取套装…</p>}
            {!presetsLoading && !matchingPresets.length && (
              <p>还没有该系列的 LoRA 套装。选好几个 LoRA 后可点「存为套装」，或在 LoRA 库中管理。</p>
            )}
            {matchingPresets.map(preset => (
              <div className="lora-preset-option" key={preset.id}>
                {preset.cover_thumbnail_url && (
                  <img className="lora-preset-thumb" src={preset.cover_thumbnail_url} alt="" />
                )}
                <div className="lora-preset-meta">
                  <strong>{preset.name}</strong>
                  <small>
                    {preset.loras.length} 项 LoRA
                    {preset.model_profile_id ? ` · ${preset.model_profile_id}` : ""}
                    {preset.missing_count > 0 ? ` · ${preset.missing_count} 项本地缺失` : ""}
                  </small>
                  <div className="lora-preset-tags">
                    {preset.loras.map((entry, idx) => (
                      <span key={entry.sha256 || `${entry.logical_id}-${idx}`}>
                        {entry.display_name || entry.file_name} ({entry.weight})
                      </span>
                    ))}
                  </div>
                </div>
                <div className="lora-preset-option-actions">
                  <button type="button" onClick={() => applyPreset(preset, "replace")}>
                    替换应用
                  </button>
                  <button
                    type="button"
                    disabled={items.length >= 16}
                    onClick={() => applyPreset(preset, "append")}
                  >
                    叠加
                  </button>
                </div>
              </div>
            ))}
            <button type="button" disabled={presetsLoading} onClick={() => setPresetEpoch(n => n + 1)}>
              刷新套装
            </button>
          </div>
        )}
        {saveOpen && (
          <div className="lora-choices lora-save-preset">
            <strong>将当前 {items.length} 项 LoRA 存为效果套装</strong>
            <label>
              套装名称
              <input
                maxLength={120}
                placeholder="例如：MOSS · Nam画风 + 去条纹"
                value={saveName}
                onChange={e => setSaveName(e.target.value)}
              />
            </label>
            <label>
              备注（可选）
              <input
                maxLength={1000}
                placeholder="记录适用画风、推荐步数/CFG 等"
                value={saveNotes}
                onChange={e => setSaveNotes(e.target.value)}
              />
            </label>
            <div className="lora-actions">
              <button
                type="button"
                disabled={saveBusy || !saveName.trim()}
                onClick={() => void saveCurrentAsPreset()}
              >
                {saveBusy ? "正在保存…" : "保存套装"}
              </button>
              <button type="button" onClick={() => setSaveOpen(false)}>
                取消
              </button>
            </div>
          </div>
        )}
        {items.length > 0 && (
          <div className="lora-auto-trigger-bar">
            <label className="lora-picker-check">
              <input
                type="checkbox"
                checked={autoInjectTriggers}
                onChange={e => {
                  const next = e.target.checked;
                  setAutoInjectTriggers(next);
                  writeAutoInjectLoraTriggers(next);
                }}
              />
              <span>出图自动前置 LoRA 触发词</span>
            </label>
            {autoInjectTriggers ? (
              activeAutoTriggers.length > 0 ? (
                <div className="lora-preset-tags" title="提交到 ComfyUI 时会自动去重并前置到正向提示词开头">
                  {activeAutoTriggers.map(word => (
                    <span key={word}>{word}</span>
                  ))}
                </div>
              ) : (
                <small className="lora-inline-hint">当前已启用 LoRA 无需额外触发词</small>
              )
            ) : (
              <small className="lora-inline-hint">已关闭自动注入，需手动在提示词中填写触发词</small>
            )}
          </div>
        )}
        {stackWarnings.length > 0 && (
          <div className="lora-stack-warnings" role="status">
            {stackWarnings.map(warn => (
              <div key={warn.id} className={`lora-stack-warning is-${warn.level}`}>
                <span>{warn.message}</span>
                {warn.dropShas && warn.dropShas.length > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      onChange(
                        items.map(entry =>
                          entry.sha256 && warn.dropShas?.includes(entry.sha256)
                            ? {...entry, enabled: false}
                            : entry,
                        ),
                      )
                    }
                  >
                    仅留最新
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
        {items.map((item, i) => {
          const asset = assets.find(a => a.sha256 === item.sha256);
          const title = asset?.name || (item.sha256 ? "LoRA " + item.sha256.slice(0, 10) : item.file_name || item.logical_id);
          const result = preparation.results?.find(r => r.sha256 === item.sha256);
          const bounds = sliderBoundsFor(asset);
          return (
            <div className="lora-selected" key={item.sha256 || i}>
              <div className="lora-card-heading">
                <label className="lora-enabled">
                  <input
                    aria-label={"启用 " + title}
                    type="checkbox"
                    checked={item.enabled !== false}
                    onChange={e => edit(i, {enabled: e.target.checked})}
                  />
                  {asset?.cover_thumbnail_url && (
                    <img className="lora-selected-thumb" src={asset.cover_thumbnail_url} alt="" />
                  )}
                  <span>
                    {i + 1}. {title}
                    {asset && (
                      <em className="lora-cat-badge">
                        {asset.subcategory || loraCategories[normalizeLoraCategory(asset.category)]}
                      </em>
                    )}
                    {asset?.turbo_compat === "avoid" && (
                      <em className="lora-compat-badge is-avoid">{turboCompatShortLabels.avoid}</em>
                    )}
                    {asset?.turbo_compat === "caution" && isTurboModel && (
                      <em className="lora-compat-badge is-caution">{turboCompatShortLabels.caution}</em>
                    )}
                  </span>
                </label>
                <div className="lora-card-actions">
                  {ordered && (
                    <>
                      <button
                        type="button"
                        title="上移"
                        aria-label={"上移 " + title}
                        disabled={!i}
                        onClick={() => move(i, i - 1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        title="下移"
                        aria-label={"下移 " + title}
                        disabled={i === items.length - 1}
                        onClick={() => move(i, i + 1)}
                      >
                        ↓
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    title="移除"
                    aria-label={"移除 " + title}
                    onClick={() => onChange(items.filter((_, n) => n !== i))}
                  >
                    移除
                  </button>
                </div>
              </div>
              <div className="lora-weight-row">
                <label className="lora-weight">
                  权重
                  <WeightInput value={item.weight} onChange={weight => edit(i, {weight})} />
                </label>
                <input
                  type="range"
                  className="lora-weight-slider"
                  aria-label={"滑动调整 " + title + " 权重"}
                  min={bounds.min}
                  max={bounds.max}
                  step="0.05"
                  value={Math.max(bounds.min, Math.min(bounds.max, item.weight))}
                  onChange={e => edit(i, {weight: Number(e.target.value)})}
                />
              </div>
              <details className="lora-advanced">
                <summary>高级设置</summary>
                {(asset?.summary || asset?.notes) && (
                  <div className="lora-selected-guide">
                    {asset?.summary && <p><strong>作用：</strong>{asset.summary}</p>}
                    {asset?.notes && <p className="lora-guide-notes"><strong>说明：</strong>{asset.notes}</p>}
                  </div>
                )}
                {family !== "moss" && target?.lora_loader !== "LoraLoaderModelOnly" && (
                  <label>
                    文本编码器权重
                    <input
                      type="number"
                      min={LORA_MIN_WEIGHT}
                      max={LORA_MAX_WEIGHT}
                      step="0.05"
                      placeholder="跟随权重"
                      value={item.clip_weight ?? ""}
                      onChange={e => edit(i, {clip_weight: e.target.value === "" ? null : Number(e.target.value)})}
                    />
                  </label>
                )}
                {!item.sha256 && (
                  <>
                    <label>
                      资源 ID
                      <input value={item.logical_id} onChange={e => edit(i, {logical_id: e.target.value})} />
                    </label>
                    <label>
                      文件名
                      <input value={item.file_name} onChange={e => edit(i, {file_name: e.target.value})} />
                    </label>
                  </>
                )}
                <label>
                  触发词（每行一项）
                  <textarea
                    value={item.trigger_words.join("\n")}
                    onChange={e => edit(i, {trigger_words: e.target.value.split("\n")})}
                  />
                </label>
              </details>
              {(asset?.weight_hint || asset?.summary) && (
                <small className="lora-inline-hint">
                  {asset.weight_hint ? `建议：${asset.weight_hint}` : asset.summary}
                </small>
              )}
              {preparation.state === "ready" && result?.installed && item.enabled !== false && (
                <small className="lora-installed">
                  {result.cached ? "Drive 已保存 · " : ""}当前环境可用
                  {result.restored ? " · 已从 Drive 恢复" : ""}
                </small>
              )}
            </div>
          );
        })}
        <div className="lora-actions">
          <button
            type="button"
            aria-expanded={picker}
            disabled={items.length >= 16}
            onClick={() => setPicker(open => !open)}
          >
            从库中选择
          </button>
          {disabled ? <span aria-disabled="true">管理 LoRA 库</span> : <Link to="/loras">管理 LoRA 库</Link>}
        </div>
        {error && !picker && <p role="alert">{error}</p>}
        <details>
          <summary>手动填写已有服务器文件</summary>
          <button
            type="button"
            disabled={items.length >= 16}
            onClick={() =>
              onChange([
                ...items,
                {
                  logical_id: "lora-" + crypto.randomUUID().slice(0, 8),
                  file_name: "",
                  weight: 1,
                  trigger_words: [],
                  required: true,
                  source: {kind: "user"},
                },
              ])
            }
          >
            添加手动 LoRA
          </button>
        </details>
      </fieldset>
      {items.some(r => r.enabled !== false && r.trigger_words.some(w => w.trim())) && (
        <div className="lora-actions">
          <button
            type="button"
            disabled={disabled}
            onClick={async () => {
              const words = [
                ...new Set(
                  items
                    .filter(r => r.enabled !== false)
                    .flatMap(r => r.trigger_words)
                    .map(w => w.trim())
                    .filter(Boolean),
                ),
              ];
              try {
                await navigator.clipboard.writeText(words.join(", "));
                setCopyNotice("已复制启用项的触发词。");
              } catch {
                setCopyNotice("请手动复制：" + words.join(", "));
              }
            }}
          >
            复制已启用的触发词
          </button>
          <small>
            {family === "moss"
              ? "原文直出时，请将需要的触发词粘贴到正文。"
              : "更新提示词会参考启用项的触发词。直出时可复制到正文。"}
          </small>
        </div>
      )}
      {copyNotice && <small role="status">{copyNotice}</small>}
      {preparation.message && (
        <div className="lora-preparation" role={preparation.state === "failed" ? "alert" : "status"}>
          {preparation.message}
          {preparation.state === "preparing" && (
            <progress
              aria-label="LoRA 准备进度"
              {...(preparation.progress != null ? {value: preparation.progress, max: 1} : {})}
            />
          )}
          {["failed", "ready"].includes(preparation.state) && (
            <button type="button" disabled={disabled} onClick={preparation.retry}>
              {preparation.state === "failed" ? "重试准备" : "重新检查环境"}
            </button>
          )}
        </div>
      )}
      {modalContent && typeof document !== "undefined" ? createPortal(modalContent, document.body) : modalContent}
    </section>
  );
}
