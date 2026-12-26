import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DirectionExplorationModal } from "./DirectionExplorationModal";
import { computeDraftDimensions, sanitizePreviewSettings } from "../lib/directionExploration";
import type { GenerationTarget } from "../lib/types";

const apiRequestMock = vi.fn();

vi.mock("../lib/api", () => ({
  ApiClientError: class ApiClientError extends Error {},
  apiRequest: (...args: unknown[]) => apiRequestMock(...args),
}));

const ANIMA_TARGETS: GenerationTarget[] = [
  {
    remote_profile_id: "colab-1",
    remote_display_name: "Colab GPU",
    workflow_profile_id: "v3_aesthetic_v1_1",
    workflow_display_name: "ANIMA Aesthetic v1.1",
    workflow_kind: "txt2img_basic",
    compatible_model_profiles: ["anima_aesthetic_v1_1"],
    availability: "ready",
    host_fingerprint_ready: true,
    auth_type: "password",
    private_key_passphrase_configured: false,
    connection_type: "http",
  } as GenerationTarget,
  {
    remote_profile_id: "colab-1",
    remote_display_name: "Colab GPU",
    workflow_profile_id: "v3_anima_turbo_v1_2",
    workflow_display_name: "ANIMA Turbo v1.2",
    workflow_kind: "txt2img_basic",
    compatible_model_profiles: ["anima_turbo_v1_2"],
    availability: "ready",
    host_fingerprint_ready: true,
    auth_type: "password",
    private_key_passphrase_configured: false,
    connection_type: "http",
  } as GenerationTarget,
];

afterEach(() => {
  cleanup();
  localStorage.clear();
  apiRequestMock.mockReset();
});

describe("computeDraftDimensions & sanitizePreviewSettings", () => {
  it("scales dimensions within 768 preserving aspect ratio and multiples of 16", () => {
    expect(computeDraftDimensions(896, 1152)).toEqual({ width: 592, height: 768 });
    expect(computeDraftDimensions(1024, 1024)).toEqual({ width: 768, height: 768 });
    expect(computeDraftDimensions(1344, 768)).toEqual({ width: 768, height: 512 });
    expect(computeDraftDimensions(640, 640)).toEqual({ width: 640, height: 640 });
  });

  it("strips stale workflow schema and overrides from direct preview settings", () => {
    const clean = sanitizePreviewSettings({
      width: 592,
      height: 768,
      steps: 10,
      cfg: 1,
      sampler: "euler",
      scheduler: "simple",
      preset_id: "aesthetic_v1_1_baseline",
      parameter_schema: { version: 1, workflowId: "v3_aesthetic_v1_1", templateRevision: "rev", fields: [] },
      workflow_parameter_overrides: { width: 896, height: 1152, steps: 30, batch_size: 4 },
    } as Record<string, unknown>);
    expect(clean).toEqual({
      width: 592,
      height: 768,
      steps: 10,
      cfg: 1,
      sampler: "euler",
      scheduler: "simple",
      batch_size: 1,
      seed: -1,
    });
  });
});

describe("DirectionExplorationModal", () => {
  it("generates 3 directions, runs fast Turbo + draft-res preview, and supports lightbox + refine", async () => {
    const onAdopt = vi.fn();
    const onAdoptAndRefine = vi.fn();
    const onClose = vi.fn();

    apiRequestMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/v3/workbench/explore-directions") {
        const body = JSON.parse(String(init?.body || "{}"));
        expect(body.family).toBe("anima");
        expect(body.count).toBe(3);
        return {
          exploration_id: "exp_1",
          family: "anima",
          axis: body.axis,
          engine: "prompt_assistant_llm",
          directions: [
            {
              id: "dir_1",
              title: "近景月光特写",
              angle_tag: "特写 · 逆光",
              summary: "半身特写突出情绪和月光发丝。",
              contrast_point: "最近镜头、情绪最集中",
              positive: "1girl, close-up, moonlight backlighting",
              negative: "lowres",
              warnings: [],
            },
            {
              id: "dir_2",
              title: "广角屋顶夜景",
              angle_tag: "广角 · 叙事",
              summary: "大景深城市屋顶与星空。",
              contrast_point: "空间感和叙事氛围最强",
              positive: "1girl, wide shot, rooftop, night city",
              negative: "lowres",
              warnings: [],
            },
            {
              id: "dir_3",
              title: "低机位仰拍风吹衣摆",
              angle_tag: "仰拍 · 动态",
              summary: "低角度仰拍突出动态与满月。",
              contrast_point: "视觉张力最强",
              positive: "1girl, from below, full moon, wind",
              negative: "lowres",
              warnings: [],
            },
          ],
        };
      }
      if (path === "/api/v3/direct-prompt/runs") {
        const body = JSON.parse(String(init?.body || "{}"));
        expect(body.model_profile).toBe("anima_turbo_v1_2");
        expect(body.workflow_profile_id).toBe("v3_anima_turbo_v1_2");
        expect(body.settings.steps).toBe(10);
        expect(body.settings.width).toBe(592);
        expect(body.settings.height).toBe(768);
        expect(body.settings.batch_size).toBe(1);
        const idx = body.positive_prompt.includes("close-up") ? 1 : body.positive_prompt.includes("wide shot") ? 2 : 3;
        return { id: `run_${idx}`, state: "queued", progress: 0.1, status_message: "queued" };
      }
      if (path.startsWith("/api/v3/generation-runs/") && path.endsWith("/artifacts")) {
        const id = path.split("/")[4];
        return { items: [{ id: `art_${id}`, content_url: `/img/${id}.png`, thumbnail_url: `/thumb/${id}.png` }] };
      }
      if (path.startsWith("/api/v3/generation-runs/")) {
        const id = path.split("/")[4];
        return { id, state: "completed", progress: 1, status_message: "completed" };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    render(
      <DirectionExplorationModal
        open={true}
        family="anima"
        familyLabel="ANIMA"
        initialSourceText="月光下的少女"
        currentPositive="1girl, moonlight"
        currentNegative="lowres"
        currentModelProfile="anima_aesthetic_v1_1"
        currentModelLabel="ANIMA Aesthetic v1.1"
        allTargets={ANIMA_TARGETS}
        currentTarget={ANIMA_TARGETS[0]}
        baseSettings={{ width: 896, height: 1152, steps: 30, cfg: 4.5, sampler: "er_sde", scheduler: "simple" }}
        projectName="ANIMA"
        canGenerate={true}
        onClose={onClose}
        onAdopt={onAdopt}
        onAdoptAndRefine={onAdoptAndRefine}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "生成 3 条方向方案" }));

    expect(await screen.findByText(/#1 近景月光特写/)).toBeTruthy();
    expect(screen.getByText(/#2 广角屋顶夜景/)).toBeTruthy();
    expect(screen.getByText(/#3 低机位仰拍风吹衣摆/)).toBeTruthy();

    fireEvent.click(screen.getByRole("checkbox", { name: /快速探路（Turbo）/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /低清草图探路/ }));
    fireEvent.click(screen.getByRole("button", { name: "全方向一键出图（3 张）" }));

    await waitFor(() => {
      expect(screen.getByAltText("方向 1：近景月光特写")).toBeTruthy();
      expect(screen.getByAltText("方向 2：广角屋顶夜景")).toBeTruthy();
      expect(screen.getByAltText("方向 3：低机位仰拍风吹衣摆")).toBeTruthy();
    });

    // Open lightbox on direction 1, navigate next to direction 2, and click 选定并精绘
    fireEvent.click(screen.getByAltText("方向 1：近景月光特写"));
    fireEvent.click(screen.getByRole("button", { name: "下一张方向图" }));
    const refineBtns = screen.getAllByRole("button", { name: "选定并精绘" });
    fireEvent.click(refineBtns[refineBtns.length - 1]);
    expect(onAdoptAndRefine).toHaveBeenCalledTimes(1);
    expect(onAdoptAndRefine.mock.calls[0][0].id).toBe("dir_2");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("uses staged outline planning + batched expansion for 16 routes and supports starring filter", async () => {
    apiRequestMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/v3/workbench/explore-directions/plan") {
        const body = JSON.parse(String(init?.body || "{}"));
        const start = body.start_index || 1;
        const n = body.count || 10;
        expect(n).toBeLessThanOrEqual(10);
        return {
          exploration_id: "exp_16",
          family: "anima",
          axis: "auto",
          engine: "prompt_assistant_llm",
          outlines: Array.from({ length: n }, (_, i) => ({
            id: `dir_${start + i}`,
            title: `创意路线${start + i}`,
            angle_tag: `视角${start + i}`,
            summary: `第 ${start + i} 条创意画面看点`,
            contrast_point: `差异点 ${start + i}`,
          })),
        };
      }
      if (path === "/api/v3/workbench/explore-directions/expand-batch") {
        const body = JSON.parse(String(init?.body || "{}"));
        expect(body.outlines.length).toBeLessThanOrEqual(4);
        return {
          family: "anima",
          axis: "auto",
          engine: "prompt_assistant_llm",
          directions: body.outlines.map((o: { id: string; title: string; angle_tag: string; summary: string; contrast_point: string }) => ({
            ...o,
            positive: `1girl, moonlight, route ${o.id}`,
            negative: "lowres",
            warnings: [],
          })),
        };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    render(
      <DirectionExplorationModal
        open={true}
        family="anima"
        familyLabel="ANIMA"
        initialSourceText="月光下的少女"
        currentPositive=""
        currentNegative="lowres"
        currentModelProfile="anima_aesthetic_v1_1"
        currentModelLabel="ANIMA Aesthetic v1.1"
        allTargets={ANIMA_TARGETS}
        currentTarget={ANIMA_TARGETS[0]}
        baseSettings={{ width: 896, height: 1152 }}
        projectName="ANIMA"
        canGenerate={true}
        onClose={() => {}}
        onAdopt={() => {}}
        onAdoptAndRefine={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "16" }));
    fireEvent.click(screen.getByRole("button", { name: "生成 16 条方向方案" }));

    expect(await screen.findByText(/#16 创意路线16/)).toBeTruthy();
    await waitFor(() => expect(screen.getByRole("button", { name: "全方向一键出图（16 张）" })).toBeTruthy());

    // Star route #3 and filter to starred only
    fireEvent.click(screen.getByRole("button", { name: "标星方向 3" }));
    fireEvent.click(screen.getByRole("button", { name: "已标星 ★ (1)" }));
    expect(screen.getByText(/#3 创意路线3/)).toBeTruthy();
    expect(screen.queryByText(/#1 创意路线1/)).toBeNull();
  });

  it("submits preview runs to preferredEnvironmentId even if currentTarget came from an offline remote", async () => {
    const offlineTarget: GenerationTarget = {
      ...ANIMA_TARGETS[1],
      remote_profile_id: "offline-ssh-1",
      remote_display_name: "Offline SSH",
      availability: "unavailable",
    };
    const submittedRemotes: string[] = [];

    apiRequestMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/v3/workbench/explore-directions") {
        return {
          family: "anima",
          axis: "auto",
          directions: [
            {
              id: "dir_1",
              title: "方向一",
              angle_tag: "特写",
              summary: "摘要一",
              contrast_point: "对比一",
              positive: "1girl, test prompt 1",
              negative: "",
              warnings: [],
            },
          ],
        };
      }
      if (path === "/api/v3/direct-prompt/runs") {
        const body = JSON.parse(String(init?.body || "{}"));
        submittedRemotes.push(body.remote_profile_id);
        return { id: "run_live_1", state: "completed", progress: 1, status_message: "已完成", artifact_count: 1 };
      }
      if (path === "/api/v3/generation-runs/run_live_1") {
        return { id: "run_live_1", state: "completed", progress: 1, status_message: "已完成", artifact_count: 1 };
      }
      if (path === "/api/v3/generation-runs/run_live_1/artifacts") {
        return { items: [{ id: "a1", removed: false, content_url: "/img.png", thumbnail_url: "/thumb.png" }] };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    render(
      <DirectionExplorationModal
        open={true}
        family="anima"
        familyLabel="ANIMA"
        initialSourceText="测试角色"
        currentPositive=""
        currentNegative=""
        currentModelProfile="anima_turbo_v1_2"
        currentModelLabel="ANIMA Turbo v1.2"
        allTargets={[offlineTarget, ANIMA_TARGETS[1]]}
        currentTarget={offlineTarget}
        preferredEnvironmentId="colab-1"
        baseSettings={{ width: 896, height: 1152, steps: 10, cfg: 1 }}
        projectName="ANIMA"
        canGenerate={true}
        onClose={() => {}}
        onAdopt={() => {}}
        onAdoptAndRefine={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "生成 3 条方向方案" }));
    expect(await screen.findByText(/#1 方向一/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "全方向一键出图（1 张）" }));
    await waitFor(() => expect(submittedRemotes).toEqual(["colab-1"]));
  });

  it("prefetches direction #2 while direction #1 is still running and keeps #3 waiting in a 2-slot sliding window", async () => {
    const submittedOrder: string[] = [];
    const runStatesById: Record<string, string> = {};

    apiRequestMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/v3/workbench/explore-directions") {
        return {
          family: "anima",
          axis: "auto",
          directions: [1, 2, 3].map((n) => ({
            id: `dir_${n}`,
            title: `方向${n}`,
            angle_tag: "特写",
            summary: `摘要${n}`,
            contrast_point: `对比${n}`,
            positive: `1girl, prompt ${n}`,
            negative: "",
            warnings: [],
          })),
        };
      }
      if (path === "/api/v3/direct-prompt/runs") {
        const body = JSON.parse(String(init?.body || "{}"));
        const idx = submittedOrder.length + 1;
        const runId = `run_pipe_${idx}`;
        submittedOrder.push(body.positive_prompt);
        runStatesById[runId] = "running";
        return { id: runId, state: "queued", progress: 0.1, status_message: "已排队", artifact_count: 0 };
      }
      if (path.startsWith("/api/v3/generation-runs/") && path.endsWith("/artifacts")) {
        return { items: [{ id: "a1", removed: false, content_url: "/img.png", thumbnail_url: "/thumb.png" }] };
      }
      if (path.startsWith("/api/v3/generation-runs/")) {
        const runId = path.split("/").pop() || "";
        const st = runStatesById[runId] || "running";
        return {
          id: runId,
          state: st,
          progress: st === "completed" ? 1 : 0.4,
          status_message: st === "completed" ? "已完成" : "生成中",
          artifact_count: st === "completed" ? 1 : 0,
        };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    render(
      <DirectionExplorationModal
        open={true}
        family="anima"
        familyLabel="ANIMA"
        initialSourceText="测试角色"
        currentPositive=""
        currentNegative=""
        currentModelProfile="anima_turbo_v1_2"
        currentModelLabel="ANIMA Turbo v1.2"
        allTargets={ANIMA_TARGETS}
        currentTarget={ANIMA_TARGETS[1]}
        preferredEnvironmentId="colab-1"
        baseSettings={{ width: 896, height: 1152, steps: 10, cfg: 1 }}
        projectName="ANIMA"
        canGenerate={true}
        onClose={() => {}}
        onAdopt={() => {}}
        onAdoptAndRefine={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "生成 3 条方向方案" }));
    expect(await screen.findByText(/#3 方向3/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "全方向一键出图（3 张）" }));

    // Direction #1 AND prefetched direction #2 should BOTH be submitted in order while #1 is still running,
    // while direction #3 waits until a slot opens.
    await waitFor(() => expect(submittedOrder).toEqual(["1girl, prompt 1", "1girl, prompt 2"]));
    expect(submittedOrder).toHaveLength(2);

    // Complete #1 -> #3 gets submitted into the freed prefetch slot
    runStatesById["run_pipe_1"] = "completed";
    await waitFor(() => expect(submittedOrder).toEqual(["1girl, prompt 1", "1girl, prompt 2", "1girl, prompt 3"]), {
      timeout: 3000,
    });

    // Complete #2 and #3 cleanly
    runStatesById["run_pipe_2"] = "completed";
    runStatesById["run_pipe_3"] = "completed";
    await waitFor(() => expect(screen.getByRole("button", { name: "全方向一键出图（3 张）" })).toBeTruthy(), {
      timeout: 3000,
    });
  });

  it("isolates cache by scopeKey and detects main prompt drift for one-click re-exploration", async () => {
    const exploredPayloads: Array<{ source_text: string; current_positive: string }> = [];
    apiRequestMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/v3/workbench/explore-directions") {
        const body = JSON.parse(String(init?.body || "{}"));
        exploredPayloads.push({ source_text: body.source_text, current_positive: body.current_positive });
        const suffix = exploredPayloads.length;
        return {
          exploration_id: `exp_sync_${suffix}`,
          family: "anima",
          axis: body.axis,
          engine: "prompt_assistant_llm",
          directions: [
            {
              id: `dir_${suffix}_1`,
              title: `方案${suffix}`,
              angle_tag: "视角",
              summary: "概要",
              contrast_point: "差异",
              positive: `${body.current_positive}, variant_${suffix}`,
              negative: "",
              warnings: [],
            },
          ],
        };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const baseProps = {
      open: true,
      family: "anima" as const,
      familyLabel: "ANIMA",
      currentNegative: "",
      currentModelProfile: "anima_turbo_v1_2",
      currentModelLabel: "ANIMA Turbo v1.2",
      allTargets: ANIMA_TARGETS,
      currentTarget: ANIMA_TARGETS[1],
      preferredEnvironmentId: "colab-1",
      baseSettings: { width: 896, height: 1152, steps: 10, cfg: 1 },
      projectName: "ANIMA",
      canGenerate: true,
      onClose: () => {},
      onAdopt: () => {},
      onAdoptAndRefine: () => {},
    };

    const { rerender } = render(
      <DirectionExplorationModal
        {...baseProps}
        scopeKey="ws-alpha"
        initialSourceText="旧想法"
        currentPositive="1girl, old prompt"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "生成 3 条方向方案" }));
    expect(await screen.findByText(/#1 方案1/)).toBeTruthy();

    // Editing main prompt in the same workspace triggers drift banner and one-click re-explore with new prompt
    rerender(
      <DirectionExplorationModal
        {...baseProps}
        scopeKey="ws-alpha"
        initialSourceText="新想法"
        currentPositive="1girl, manually edited prompt"
      />,
    );
    expect(screen.getByText(/主界面提示词已更新/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "按最新提示词重探 3 条" }));
    expect(await screen.findByText(/#1 方案2/)).toBeTruthy();
    expect(exploredPayloads[1]).toEqual({
      source_text: "新想法",
      current_positive: "1girl, manually edited prompt",
    });

    // Switching to another workspace isolates cache and clears ws-alpha directions
    rerender(
      <DirectionExplorationModal
        {...baseProps}
        scopeKey="ws-beta"
        initialSourceText="另一个会话想法"
        currentPositive="1boy, cyber alley"
      />,
    );
    expect(screen.queryByText(/#1 方案2/)).toBeNull();
    expect(screen.getByLabelText("本次探索的核心想法")).toHaveValue("另一个会话想法");
  });
});
