import {NavLink, Outlet, useLocation} from "react-router-dom";
import {useState} from "react";
import {BookBookmark, Bookmarks, BookOpenText, ChatCircleDots, GearSix, Hash, Images, ImageSquare, PaintBrush, TextAlignLeft, FlowArrow, DotsThree, CaretDown, Leaf, Sparkle, PlugsConnected} from "@phosphor-icons/react";
import type {BootstrapResponse} from "../lib/types";
import {AppearanceControls} from "./AppearanceControls";
import {QuickColabReconnectModal} from "./QuickColabReconnectModal";

const primaryNav = [
  {to: "/moss", icon: Leaf, label: "MOSS 工作台", title: "MOSS 工作台 · 结构化分块提示词创作"},
  {to: "/krea", icon: Sparkle, label: "Krea 2 工作台", title: "Krea 2 工作台 · 12B DiT 官方 Turbo/Raw 与去限制版生图"},
  {to: "/workbench", icon: ChatCircleDots, label: "工作台", title: "工作台 · Anima 对话式提示词与生图"},
  {to: "/novel", icon: BookOpenText, label: "小说拆景", title: "小说拆景 · 从长篇小说提取高光场景并转提示词"},
  {to: "/references", icon: BookBookmark, label: "参考案例", title: "参考案例"},
  {to: "/artists", icon: PaintBrush, label: "画师", title: "画师"},
  {to: "/loras", icon: Bookmarks, label: "LoRA 库", title: "LoRA 库 · 管理本地模型资源"},
  {to: "/tags", icon: Hash, label: "标签", title: "标签"},
  {to: "/personal-tags", icon: Bookmarks, label: "个人标签超市", title: "个人标签超市"},
  {to: "/gallery", icon: Images, label: "画廊", title: "画廊"},
];
const toolNav = [
  {to: "/direct", icon: TextAlignLeft, label: "英文直出"},
  {to: "/generate", icon: ImageSquare, label: "生成"},
  {to: "/workflows", icon: FlowArrow, label: "工作流"},
];

export function AppShell({bootstrap}: {bootstrap: BootstrapResponse}) {
  const [expanded, setExpanded] = useState(() => {try {return localStorage.getItem("anima-navigation-expanded") === "true";} catch {return false;}});
  const [reconnectOpen, setReconnectOpen] = useState(false);
  const location = useLocation();
  const isToolActive = toolNav.some(item => location.pathname.startsWith(item.to));
  return (
    <div className="app-shell" data-navigation={expanded ? "expanded" : "compact"}>
      <a className="skip-to-content" href="#main-content">跳到内容</a>
      <aside className="sidebar">
        <div className="brand" aria-label="ANIMA Prompt Studio">
          <span className="brand-mark" aria-hidden="true"><Leaf size={28} weight="duotone" /></span>
          <span className="brand-copy"><strong>ANIMA</strong><small>Prompt Studio</small></span>
        </div>
        <button className="navigation-toggle" type="button" aria-label={expanded ? "收起导航" : "展开导航"} aria-expanded={expanded} onClick={() => {
          setExpanded(!expanded); try {localStorage.setItem("anima-navigation-expanded", String(!expanded));} catch { /* Keep the current in-memory preference. */ }
        }}>{expanded ? "收起" : "菜单"}</button>
        <nav className="primary-nav" aria-label="主导航">
          {primaryNav.map(item => <NavLink key={item.to} to={item.to} aria-label={item.label} title={item.title || item.label} className={({isActive}) => `nav-item${isActive ? " is-active" : ""}`}>
            <span className="nav-glyph" aria-hidden="true"><item.icon size={20} /></span><span>{item.label}</span>
          </NavLink>)}
          <details className={`nav-more${isToolActive ? " has-active-route" : ""}`}>
            <summary className="nav-item" aria-label="更多工具" title="更多工具"><span className="nav-glyph" aria-hidden="true"><DotsThree size={22} /></span><span>更多工具</span><CaretDown size={13} aria-hidden="true" /></summary>
            <div className="nav-more-items">
              {toolNav.map(item => <NavLink key={item.to} to={item.to} aria-label={item.label} className={({isActive}) => `nav-item${isActive ? " is-active" : ""}`} onClick={event => event.currentTarget.closest("details")?.removeAttribute("open")}>
                <span className="nav-glyph" aria-hidden="true"><item.icon size={19} /></span><span>{item.label}</span>
              </NavLink>)}
            </div>
          </details>
        </nav>
        <div className="shell-appearance"><AppearanceControls compact /></div>
        {bootstrap.features.remote_generation && (
          <button
            type="button"
            className="nav-item nav-item--reconnect"
            aria-label="快速重连 Colab"
            title="快速重连 Colab · 粘贴一次自动更新连接并刷新云端模型"
            onClick={() => setReconnectOpen(true)}
          >
            <span className="nav-glyph" aria-hidden="true"><PlugsConnected size={20} /></span><span>重连 Colab</span>
          </button>
        )}
        <NavLink to="/settings" className={({isActive}) => `nav-item nav-item--settings${isActive ? " is-active" : ""}`} aria-label="设置">
          <span className="nav-glyph" aria-hidden="true"><GearSix size={20} /></span><span>设置</span>
        </NavLink>
        <div className="sidebar-status" title={bootstrap.data_pack.id || "未安装本地数据包"}>
          <span className={`status-dot${bootstrap.data_pack.ready ? " is-ready" : ""}`} />
          <div><strong>{bootstrap.data_pack.ready ? "本地资料就绪" : "缺少数据包"}</strong><small>V3 · {bootstrap.app_version}</small></div>
        </div>
      </aside>
      {/* Keep this outlet mounted in the same position across all appearances. */}
      <main className="main-stage" id="main-content" tabIndex={-1}><Outlet context={bootstrap.model_profile_options} /></main>
      <QuickColabReconnectModal open={reconnectOpen} onClose={() => setReconnectOpen(false)} />
    </div>
  );
}
