import {useEffect, useState} from "react";
import {apiRequest} from "../lib/api";
import {
  createLoraPresetFromWorkflow,
  deleteLibraryLora,
  deleteLoraPreset,
  families,
  libraryPath,
  listLoraPresets,
  updateLoraPreset,
  type LibraryListing,
  type LibraryLora,
  type LoraFamily,
  type LoraPreset,
} from "../lib/loraLibrary";
import type {ModelProfileOption} from "../lib/types";
import "../components/loraLibrary.css";

function AssetEditor({
  asset,
  profiles,
  onSaved,
  onClose,
}: {
  asset: LibraryLora;
  profiles: ModelProfileOption[];
  onSaved: () => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(asset.name);
  const [family, setFamily] = useState(asset.family);
  const [models, setModels] = useState(asset.model_profiles);
  const [words, setWords] = useState(asset.trigger_words.join("\n"));
  const [weight, setWeight] = useState(String(asset.weight));
  const [clip, setClip] = useState(asset.clip_weight?.toString() || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const options = profiles.filter(p => (p.family || "anima").toLowerCase() === family);
  return (
    <form
      onSubmit={async event => {
        event.preventDefault();
        if (busy) return;
        setBusy(true);
        setError("");
        try {
          await apiRequest(libraryPath + "/" + encodeURIComponent(asset.sha256), {
            method: "PUT",
            body: JSON.stringify({
              name: name.trim(),
              family,
              model_profiles: models,
              trigger_words: [...new Set(words.split("\n").map(s => s.trim()).filter(Boolean))],
              weight: Number(weight),
              clip_weight: clip === "" ? null : Number(clip),
            }),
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
        <label>
          显示名称
          <input required maxLength={200} value={name} onChange={e => setName(e.target.value)} />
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
            <small>未勾选时，所选系列的工作台均可选择此项（40 层 Anima 2.9B 需显式勾选才允许加载）。这是你声明的适配范围。</small>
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
            <input type="number" required step="any" min="-2" max="2" value={weight} onChange={e => setWeight(e.target.value)} />
          </label>
          {family !== "moss" && family !== "krea" && (
            <label>
              默认文本编码器权重
              <input type="number" step="any" min="-2" max="2" placeholder="跟随权重" value={clip} onChange={e => setClip(e.target.value)} />
            </label>
          )}
        </div>
        <label>
          触发词（每行一项）
          <textarea value={words} onChange={e => setWords(e.target.value)} />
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
                min="-2"
                max="2"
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

export function LoraLibraryPage({profiles = []}: {profiles?: ModelProfileOption[]}) {
  const [tab, setTab] = useState<"files" | "presets">("files");
  const [list, setList] = useState<LibraryListing | null>(null);
  const [presets, setPresets] = useState<LoraPreset[] | null>(null);
  const [revision, setRevision] = useState(0);
  const [presetRevision, setPresetRevision] = useState(0);
  const [family, setFamily] = useState("all");
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [editingPreset, setEditingPreset] = useState<string | null>(null);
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

  const entries = list?.items.filter(
    a =>
      (family === "all" || a.family === family) &&
      (a.name + " " + a.relative_path).toLowerCase().includes(query.trim().toLowerCase()),
  );
  const filteredPresets = presets?.filter(
    p =>
      (family === "all" || p.family === family) &&
      (p.name + " " + p.notes + " " + p.loras.map(l => l.display_name || l.file_name).join(" "))
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );

  return (
    <section className="lora-library">
      <header>
        <div className="lora-header-top">
          <h1>LoRA 库</h1>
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
            <p>
              把下载好的 .safetensors 文件放入收件文件夹（放在 <code>anima/</code> 或 <code>moss/</code>{" "}
              子目录会自动分类），然后扫描。在工作台启用时，才会准备云端文件。
            </p>
            {list && (
              <small>
                收件文件夹 · <code>{list.root_path}</code>
              </small>
            )}
            <div className="lora-actions">
              <button disabled={!!busy} onClick={() => void action("open-folder")}>
                打开收件文件夹
              </button>
              <button disabled={!!busy || !!editing} onClick={() => void action("scan")}>
                {busy === "scan" ? "正在扫描…" : "扫描文件"}
              </button>
            </div>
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

      {tab === "presets" && importOpen && (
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

      <div className="lora-filters">
        <label>
          {tab === "files" ? "搜索资源" : "搜索套装"}
          <input type="search" value={query} onChange={e => setQuery(e.target.value)} />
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
        <span>{(tab === "files" ? entries?.length : filteredPresets?.length) ?? 0} 项</span>
      </div>

      {tab === "files" ? (
        <>
          {!list && !error && <p role="status">正在读取本地库…</p>}
          {list && !entries?.length && (
            <p>{list.items.length ? "没有符合筛选条件的资源。" : "文件夹尚未收录 LoRA。添加文件后点击「扫描文件」。"}</p>
          )}
          {entries?.map(asset => (
            <article key={asset.id || asset.relative_path}>
              <div>
                <h2>{asset.name}</h2>
                <small>
                  {families[asset.family]} · {asset.present ? "本地文件已找到" : "本地文件缺失"} ·{" "}
                  {(asset.size_bytes / 1048576).toFixed(1)} MiB
                </small>
              </div>
              <small>{asset.relative_path}</small>
              {!asset.valid && <p role="alert">{asset.error || "文件无效，请检查文件后重新扫描。"}</p>}
              {asset.valid && !asset.present && <p>仍可在工作台尝试从 Drive 缓存恢复，或点击下方「移除记录」清理。</p>}
              {editing === asset.id ? (
                <AssetEditor
                  asset={asset}
                  profiles={profiles}
                  onSaved={() => {
                    setEditing(null);
                    setRevision(n => n + 1);
                    setNotice("资料已保存。");
                  }}
                  onClose={() => setEditing(null)}
                />
              ) : (
                <>
                  <p>
                    默认权重 {asset.weight} · {asset.trigger_words.length ? asset.trigger_words.join("、") : "未提供触发词"}
                  </p>
                  <div className="lora-actions">
                    {asset.valid && (
                      <button
                        disabled={!!editing || !!busy}
                        onClick={() => {
                          setEditing(asset.id);
                          setNotice("");
                        }}
                      >
                        编辑资料
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={!!editing || !!busy}
                      onClick={() => void handleRemoveAsset(asset)}
                    >
                      {asset.present ? "移除记录" : "清理失效记录"}
                    </button>
                  </div>
                </>
              )}
            </article>
          ))}
        </>
      ) : (
        <>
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
