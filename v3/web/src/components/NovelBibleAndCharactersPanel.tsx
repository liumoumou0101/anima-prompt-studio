import { useEffect, useState } from "react";
import { Plus, Trash } from "@phosphor-icons/react";
import {
  emptySceneBible,
  type NovelCharacter,
  type NovelChunk,
  type SceneBible,
  type SceneBibleCharacterState,
} from "../lib/novelTypes";

export interface NovelBibleAndCharactersPanelProps {
  characters: NovelCharacter[];
  chunks: NovelChunk[];
  busy: boolean;
  onAddCharacter: (payload: { name: string; appearance: string; danbooru_tag: string }) => Promise<void>;
  onSaveCharacter: (char: NovelCharacter) => Promise<void>;
  onDeleteCharacter: (charId: string) => Promise<void>;
  onSaveChunkBible: (chunkId: string, bible: SceneBible) => Promise<void>;
}

export function NovelBibleAndCharactersPanel({
  characters,
  chunks,
  busy,
  onAddCharacter,
  onSaveCharacter,
  onDeleteCharacter,
  onSaveChunkBible,
}: NovelBibleAndCharactersPanelProps) {
  // Character quick-add
  const [newName, setNewName] = useState("");
  const [newAppearance, setNewAppearance] = useState("");
  const [newTag, setNewTag] = useState("");

  // Local editable drafts for characters so typing feels instant
  const [charDrafts, setCharDrafts] = useState<Record<string, NovelCharacter>>({});
  useEffect(() => {
    const map: Record<string, NovelCharacter> = {};
    for (const c of characters) map[c.id] = { ...c };
    setCharDrafts(map);
  }, [characters]);

  // Scene Bible selector & draft
  const [selectedChunkId, setSelectedChunkId] = useState<string>(chunks[0]?.id || "");
  useEffect(() => {
    if (!chunks.length) {
      setSelectedChunkId("");
      return;
    }
    if (!chunks.some((c) => c.id === selectedChunkId)) {
      setSelectedChunkId(chunks[0].id);
    }
  }, [chunks, selectedChunkId]);

  const activeChunk = chunks.find((c) => c.id === selectedChunkId) || chunks[0] || null;
  const [bibleDraft, setBibleDraft] = useState<SceneBible>(emptySceneBible());

  useEffect(() => {
    if (!activeChunk) {
      setBibleDraft(emptySceneBible());
      return;
    }
    const src = activeChunk.scene_bible;
    setBibleDraft({
      location_zh: src?.location_zh || "",
      location_en: src?.location_en || "",
      lighting_zh: src?.lighting_zh || "",
      lighting_en: src?.lighting_en || "",
      mood_zh: src?.mood_zh || "",
      character_states: (src?.character_states || []).map((st) => ({ ...st })),
    });
  }, [activeChunk?.id, activeChunk?.scene_bible]);

  async function submitNewChar() {
    if (!newName.trim()) return;
    await onAddCharacter({
      name: newName.trim(),
      appearance: newAppearance.trim(),
      danbooru_tag: newTag.trim(),
    });
    setNewName("");
    setNewAppearance("");
    setNewTag("");
  }

  function updateCharState(idx: number, patch: Partial<SceneBibleCharacterState>) {
    setBibleDraft((prev) => ({
      ...prev,
      character_states: prev.character_states.map((st, i) => (i === idx ? { ...st, ...patch } : st)),
    }));
  }

  return (
    <div className="novel-stack">
      {/* Scene Bible Editor */}
      <section className="novel-card">
        <div className="novel-section-head">
          <div>
            <h3>分场连续性设定卡（Scene Bible）</h3>
            <p className="novel-muted-text">
              锁定同一场次所有分镜的地点、光影与角色当前着装/战损状态；转提示词时自动注入 ANIMA / Krea 2 / MOSS，大幅减少连续动作跳戏。
            </p>
          </div>
          {chunks.length > 0 && (
            <select
              className="novel-compact-select"
              aria-label="选择场次分块"
              value={activeChunk?.id || ""}
              onChange={(e) => setSelectedChunkId(e.target.value)}
            >
              {chunks.map((c) => (
                <option key={c.id} value={c.id}>
                  #{c.chunk_index + 1} {c.chapter_title} ({c.char_count}字)
                </option>
              ))}
            </select>
          )}
        </div>

        {activeChunk ? (
          <>
            <div className="novel-field-row">
              <label className="novel-field">
                <span>固定地点（中文）</span>
                <input
                  value={bibleDraft.location_zh}
                  onChange={(e) => setBibleDraft((prev) => ({ ...prev, location_zh: e.target.value }))}
                  placeholder="例如：暴雨倾盆的破旧车站月台"
                />
              </label>
              <label className="novel-field">
                <span>固定地点（英文锚点，出图直用）</span>
                <input
                  value={bibleDraft.location_en}
                  onChange={(e) => setBibleDraft((prev) => ({ ...prev, location_en: e.target.value }))}
                  placeholder="e.g. rain-soaked abandoned train station platform at night"
                />
              </label>
            </div>

            <div className="novel-field-row">
              <label className="novel-field">
                <span>固定时间与光影（中文）</span>
                <input
                  value={bibleDraft.lighting_zh}
                  onChange={(e) => setBibleDraft((prev) => ({ ...prev, lighting_zh: e.target.value }))}
                  placeholder="例如：冷蓝闪电与闪烁的橘黄站台灯"
                />
              </label>
              <label className="novel-field">
                <span>固定光影（英文锚点）</span>
                <input
                  value={bibleDraft.lighting_en}
                  onChange={(e) => setBibleDraft((prev) => ({ ...prev, lighting_en: e.target.value }))}
                  placeholder="e.g. cold blue lightning and flickering amber platform lamps"
                />
              </label>
              <label className="novel-field">
                <span>氛围基调</span>
                <input
                  value={bibleDraft.mood_zh}
                  onChange={(e) => setBibleDraft((prev) => ({ ...prev, mood_zh: e.target.value }))}
                  placeholder="例如：紧张对峙 / 温暖静谧"
                />
              </label>
            </div>

            <div className="novel-bible-states">
              <div className="novel-section-head">
                <strong style={{ fontSize: 12 }}>本场角色当前着装 / 状态锁定</strong>
                <button
                  type="button"
                  className="novel-btn novel-btn--sm"
                  onClick={() =>
                    setBibleDraft((prev) => ({
                      ...prev,
                      character_states: [
                        ...prev.character_states,
                        { name: "", outfit_state_zh: "", outfit_state_en: "" },
                      ],
                    }))
                  }
                >
                  <Plus size={13} /> 新增角色状态
                </button>
              </div>
              {bibleDraft.character_states.length === 0 ? (
                <p className="novel-muted-text">尚未记录本场角色状态（提取连续分镜时 AI 会自动填入，也可手动添加）。</p>
              ) : (
                bibleDraft.character_states.map((st, idx) => (
                  <div key={idx} className="novel-bible-state-row">
                    <input
                      value={st.name}
                      placeholder="角色名"
                      onChange={(e) => updateCharState(idx, { name: e.target.value })}
                    />
                    <input
                      value={st.outfit_state_zh}
                      placeholder="当前着装/状态（中文，如湿透黑风衣）"
                      onChange={(e) => updateCharState(idx, { outfit_state_zh: e.target.value })}
                    />
                    <input
                      value={st.outfit_state_en}
                      placeholder="英文锚点（如 drenched black trench coat）"
                      onChange={(e) => updateCharState(idx, { outfit_state_en: e.target.value })}
                    />
                    <button
                      type="button"
                      className="novel-icon-btn"
                      title="移除"
                      onClick={() =>
                        setBibleDraft((prev) => ({
                          ...prev,
                          character_states: prev.character_states.filter((_, i) => i !== idx),
                        }))
                      }
                    >
                      <Trash size={14} />
                    </button>
                  </div>
                ))
              )}
            </div>

            <div className="novel-actions">
              <button
                type="button"
                className="novel-btn novel-btn--primary novel-btn--sm"
                disabled={busy}
                onClick={() => void onSaveChunkBible(activeChunk.id, bibleDraft)}
              >
                保存本场连续性设定
              </button>
            </div>
          </>
        ) : (
          <div className="novel-empty">暂无章节分块。</div>
        )}
      </section>

      {/* Global Character Cards */}
      <section className="novel-card">
        <div className="novel-section-head">
          <div>
            <h3>角色视觉档案（{characters.length} 位）</h3>
            <p className="novel-muted-text">
              同人作品填写 Danbooru Tag（如 <code>raiden shogun</code>、<code>lumine (genshin impact)</code>）会在 ANIMA 中强制锁入；原创作品填写详细外貌特征，全模型通用。
            </p>
          </div>
        </div>

        <div className="novel-char-grid">
          {characters.map((char) => {
            const draft = charDrafts[char.id] || char;
            return (
              <div key={char.id} className="novel-char-card">
                <div className="novel-char-card__head">
                  <strong>{draft.name}</strong>
                  <div className="novel-actions">
                    <button
                      type="button"
                      className="novel-btn novel-btn--sm"
                      disabled={busy}
                      onClick={() => void onSaveCharacter(draft)}
                    >
                      保存
                    </button>
                    <button
                      type="button"
                      className="novel-icon-btn"
                      title="删除角色"
                      onClick={() => void onDeleteCharacter(char.id)}
                    >
                      <Trash size={14} />
                    </button>
                  </div>
                </div>
                <label className="novel-field">
                  <span>外貌与固定特征</span>
                  <textarea
                    rows={2}
                    value={draft.appearance}
                    onChange={(e) =>
                      setCharDrafts((prev) => ({ ...prev, [char.id]: { ...draft, appearance: e.target.value } }))
                    }
                  />
                </label>
                <label className="novel-field">
                  <span>Danbooru 角色 Tag（同人专用，ANIMA 强锁定）</span>
                  <input
                    value={draft.danbooru_tag}
                    placeholder="例如：raiden shogun"
                    onChange={(e) =>
                      setCharDrafts((prev) => ({ ...prev, [char.id]: { ...draft, danbooru_tag: e.target.value } }))
                    }
                  />
                </label>
                <label className="novel-field">
                  <span>备注</span>
                  <input
                    value={draft.notes}
                    onChange={(e) =>
                      setCharDrafts((prev) => ({ ...prev, [char.id]: { ...draft, notes: e.target.value } }))
                    }
                  />
                </label>
              </div>
            );
          })}
        </div>

        <div className="novel-char-add">
          <input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="新增角色名"
          />
          <input
            value={newAppearance}
            onChange={(e) => setNewAppearance(e.target.value)}
            placeholder="外貌特征（发色、瞳色、服装）"
          />
          <input
            value={newTag}
            onChange={(e) => setNewTag(e.target.value)}
            placeholder="Danbooru Tag（可选）"
          />
          <button
            type="button"
            className="novel-btn novel-btn--sm"
            disabled={busy || !newName.trim()}
            onClick={() => void submitNewChar()}
          >
            <Plus size={14} /> 添加角色
          </button>
        </div>
      </section>
    </div>
  );
}
