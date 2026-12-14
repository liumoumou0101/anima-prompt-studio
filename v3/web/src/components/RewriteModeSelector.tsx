import {useId} from "react";
import {normalizeMode, type CanonicalMode, type Mode} from "../lib/conversation";
import "./rewriteModeSelector.css";

const options: {value: CanonicalMode; title: string; description: string}[] = [
  {value: "creative", title: "导演扩写", description: "主动丰富画面、光影与构图（推荐）"},
  {value: "faithful", title: "忠实转译", description: "按原意地道转英文，少加戏"},
  {value: "precise_edit", title: "精准微调", description: "只改点名处，其余保持不变"},
];

export function RewriteModeSelector({value, onChange, disabled = false, initial = false}: {
  value: Mode; onChange: (mode: CanonicalMode) => void; disabled?: boolean; initial?: boolean;
}) {
  const id = useId();
  const active = normalizeMode(value);
  return <div className="rewrite-mode" role="radiogroup" aria-labelledby={`${id}-label`} aria-describedby={`${id}-hint`}>
    <div className="rewrite-mode__heading">
      <strong id={`${id}-label`}>改写模式</strong>
      <span id={`${id}-hint`}>{initial ? "用于首次整理想法" : "点击“更新提示词”时生效"}</span>
    </div>
    <div className="rewrite-mode__options">
      {options.map(option => <label key={option.value} className="rewrite-mode__choice" title={option.description}>
        <input type="radio" name={`${id}-mode`} value={option.value} checked={active === option.value}
          disabled={disabled} onChange={() => onChange(option.value)}
          aria-labelledby={`${id}-${option.value}-title`} aria-describedby={`${id}-${option.value}-description`} />
        <span className="rewrite-mode__copy">
          <strong id={`${id}-${option.value}-title`}>{option.title}</strong>
          <span id={`${id}-${option.value}-description`}>{option.description}</span>
        </span>
      </label>)}
    </div>
  </div>;
}
