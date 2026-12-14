import {fireEvent, render, screen, waitFor} from "@testing-library/react";
import {MemoryRouter, Route, Routes, useLocation} from "react-router-dom";
import {beforeEach, describe, expect, it, vi} from "vitest";
import {NovelStudioPage} from "./NovelStudioPage";

const apiRequestMock = vi.fn();

vi.mock("../lib/api", () => ({
  apiRequest: (...args: unknown[]) => apiRequestMock(...args),
}));

function WorkbenchLocationProbe() {
  const location = useLocation();
  return <div data-testid="workbench-probe">{`${location.pathname}${location.search}`}</div>;
}

const sampleProject = {
  id: "novel_demo1",
  title: "雪夜孤城",
  char_count: 12000,
  settings: {
    density: "standard" as const,
    focus_hint: "偏重光影和人物对峙",
    style_note: "",
    prompt_mode: "creative" as const,
    model_profile: "anima_turbo_v1_1",
    batch_size: 1,
  },
  status: "done",
  progress_message: "已完成提取：共 2 个场景，1 位角色。",
  total_chunks: 3,
  selected_chunks: 3,
  done_chunks: 3,
  failed_chunks: 0,
  scene_count: 2,
  character_count: 1,
  created_at: "2026-11-30T00:00:00Z",
  updated_at: "2026-11-30T00:00:00Z",
  is_running: false,
  chunks: [
    {
      id: "chunk_1",
      project_id: "novel_demo1",
      chunk_index: 0,
      chapter_index: 1,
      chapter_title: "第一章 城门风雪",
      char_count: 4000,
      selected: true,
      status: "done" as const,
      error_message: "",
      updated_at: "2026-11-30T00:00:00Z",
    },
  ],
  characters: [
    {
      id: "char_1",
      project_id: "novel_demo1",
      name: "白露",
      aliases: ["露儿"],
      appearance: "白色长发，深红披风，手持长灯",
      danbooru_tag: "",
      notes: "原创主角",
    },
  ],
  scenes: [
    {
      id: "scene_1",
      project_id: "novel_demo1",
      chunk_id: "chunk_1",
      scene_order: 1,
      chapter_title: "第一章 城门风雪",
      title: "雪夜城楼提灯",
      score: 5,
      reason: "大雪与暖色提灯对比强烈",
      source_excerpt: "她站在城楼垛口，提灯在风雪中摇曳。",
      characters: ["白露"],
      visual_description_zh: "远景，风雪夜的古城城楼上，白发红披风少女手提暖光铜灯俯瞰漫天大雪。",
      aspect: "landscape" as const,
      positive_prompt: "",
      negative_prompt: "",
      prompt_summary: "",
      workspace_id: "",
      run_ids: [],
      pinned: false,
    },
    {
      id: "scene_2",
      project_id: "novel_demo1",
      chunk_id: "chunk_1",
      scene_order: 2,
      chapter_title: "第一章 城门风雪",
      title: "走廊脚步声",
      score: 3,
      reason: "一般过渡镜头",
      source_excerpt: "她沿着走廊慢慢走回房间。",
      characters: ["白露"],
      visual_description_zh: "中景，石砌长廊中的背影。",
      aspect: "portrait" as const,
      positive_prompt: "",
      negative_prompt: "",
      prompt_summary: "",
      workspace_id: "",
      run_ids: [],
      pinned: false,
    },
  ],
};

describe("NovelStudioPage", () => {
  beforeEach(() => {
    apiRequestMock.mockReset();
  });

  it("loads project, filters scenes by star score, converts prompt, and sends scene to workbench", async () => {
    let currentProject = structuredClone(sampleProject);

    apiRequestMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/v3/novels") {
        return {items: [currentProject]};
      }
      if (path === "/api/v3/artist-presets") {
        return {items: []};
      }
      if (path === "/api/v3/novels/novel_demo1") {
        return currentProject;
      }
      if (path === "/api/v3/novels/novel_demo1/scenes/scene_1/prompt" && init?.method === "POST") {
        currentProject = {
          ...currentProject,
          scenes: currentProject.scenes.map(scene =>
            scene.id === "scene_1"
              ? {
                  ...scene,
                  positive_prompt: "1girl, white long hair, crimson cloak, holding warm lantern on snowy city wall",
                  negative_prompt: "lowres",
                  prompt_summary: "雪夜城楼提灯",
                }
              : scene,
          ),
        };
        return currentProject.scenes[0];
      }
      if (path === "/api/v3/novels/novel_demo1/scenes/scene_1/workspace" && init?.method === "POST") {
        return {
          scene: {...currentProject.scenes[0], workspace_id: "workspace_novel99"},
          workspace: {id: "workspace_novel99"},
        };
      }
      throw new Error(`Unexpected API call: ${path}`);
    });

    render(
      <MemoryRouter initialEntries={["/novel"]}>
        <Routes>
          <Route
            path="/novel"
            element={
              <NovelStudioPage
                modelProfiles={[{id: "anima_turbo_v1_1", display_name: "Anima Turbo v1.1", variant: "turbo"}]}
                remoteEnabled={false}
              />
            }
          />
          <Route path="/workbench" element={<WorkbenchLocationProbe />} />
        </Routes>
      </MemoryRouter>,
    );

    // Wait for scenes to appear (titles are editable inputs)
    expect(await screen.findByDisplayValue("雪夜城楼提灯")).toBeInTheDocument();
    expect(screen.getByDisplayValue("走廊脚步声")).toBeInTheDocument();

    // Filter to 4★+ should hide the 3★ scene
    fireEvent.click(screen.getByRole("button", {name: /★4\+ 推荐/}));
    expect(screen.getByDisplayValue("雪夜城楼提灯")).toBeInTheDocument();
    expect(screen.queryByDisplayValue("走廊脚步声")).not.toBeInTheDocument();

    // Convert scene 1 to English prompt
    fireEvent.click(screen.getByRole("button", {name: "转英文提示词"}));
    await waitFor(() => {
      expect(screen.getByLabelText("正向英文提示词")).toHaveValue(
        "1girl, white long hair, crimson cloak, holding warm lantern on snowy city wall",
      );
    });

    // Send scene 1 to workbench and verify navigation
    fireEvent.click(screen.getByRole("button", {name: "带入工作台精修"}));
    expect(await screen.findByTestId("workbench-probe")).toHaveTextContent("/workbench?workspace=workspace_novel99");
  });
});
