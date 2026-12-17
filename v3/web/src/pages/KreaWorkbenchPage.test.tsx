import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KreaWorkbenchPage } from "./KreaWorkbenchPage";
import { KREA_MODEL_PROFILES } from "../lib/modelProfiles";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("KreaWorkbenchPage", () => {
  it("switches Krea 2 models, applies aspect chips, runs LLM prompt assist, and submits a run", async () => {
    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method || "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, body });
      if (url.includes("/api/v3/generation-targets")) {
        const model = new URL(url, "http://localhost").searchParams.get("model_profile") || "krea2_turbo_int8";
        return new Response(
          JSON.stringify({
            items: [
              {
                remote_profile_id: "colab-1",
                remote_display_name: "Colab T4",
                workflow_profile_id: `v3_${model}`,
                workflow_display_name: model,
                workflow_origin: "official",
                workflow_kind: "txt2img_basic",
                availability: "ready",
                template_revision: "rev-1",
                compatible_model_profiles: [model],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/v3/krea/prompt-assist") && method === "POST") {
        return new Response(
          JSON.stringify({
            positive: "A candid photograph of a young woman by a sunlit cafe window, warm morning light.",
            negative: "",
            changes: ["已译为 Krea 2 自然英文摄影描述"],
            warnings: [],
            engine: "prompt_assistant_llm",
            mode: "translate",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/v3/direct-prompt/runs") && method === "POST") {
        return new Response(
          JSON.stringify({ id: "run-krea-1", state: "queued", status_message: "已排队", artifact_count: 0 }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/v3/generation-runs/run-krea-1")) {
        return new Response(
          JSON.stringify({
            id: "run-krea-1",
            state: "completed",
            status_message: "已完成",
            artifact_count: 1,
            workflow_profile_id: "v3_moody_krea2_mix_v3_uncensored_fp8",
            source: { model_profile: "moody_krea2_mix_v3_uncensored_fp8", positive_prompt: "A candid photograph" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/v3/generation-runs/run-krea-1/artifacts")) {
        return new Response(
          JSON.stringify({
            items: [{ id: "art-1", content_url: "/api/v3/gallery/assets/art-1/content", thumbnail_url: "/thumb.png" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    render(
      <MemoryRouter initialEntries={["/krea"]}>
        <KreaWorkbenchPage modelProfiles={KREA_MODEL_PROFILES} remoteEnabled />
      </MemoryRouter>,
    );

    expect(screen.getByRole("heading", { name: "Krea 2 工作台" })).toBeTruthy();
    const modelSelect = screen.getByLabelText("Krea 2 模型") as HTMLSelectElement;
    expect(modelSelect.value).toBe("krea2_turbo_int8");

    fireEvent.change(modelSelect, { target: { value: "krea2_raw_int8" } });
    await waitFor(() => expect(screen.getAllByText(/52 步 · CFG 3.5/).length).toBeGreaterThan(0));

    fireEvent.change(modelSelect, { target: { value: "moody_krea2_mix_v3_uncensored_fp8" } });
    await waitFor(() => expect(screen.getAllByText(/8 步 · CFG 1/).length).toBeGreaterThan(0));

    // Apply 3:4 portrait aspect chip (896 x 1152)
    fireEvent.click(screen.getByRole("button", { name: "3:4 竖" }));
    await waitFor(() => expect(screen.getAllByText(/896 × 1152/).length).toBeGreaterThan(0));

    // Switch to Chinese->English assist mode, request suggestion, and adopt
    fireEvent.change(screen.getByLabelText("Krea 2 正向提示词"), {
      target: { value: "坐在阳光咖啡馆窗边的年轻女孩，柔和晨光" },
    });
    fireEvent.click(screen.getByLabelText("中译英精修"));
    fireEvent.click(screen.getByRole("button", { name: "获取建议" }));

    await waitFor(() => expect(screen.getByLabelText("Krea 2 建议文本")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "采用建议", hidden: true }));

    await waitFor(() => expect(screen.getByRole("button", { name: "生成图像" })).not.toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "生成图像" }));

    await waitFor(() => {
      const submit = calls.find((c) => c.url.endsWith("/api/v3/direct-prompt/runs") && c.method === "POST");
      expect(submit?.body).toMatchObject({
        model_profile: "moody_krea2_mix_v3_uncensored_fp8",
        workflow_profile_id: "v3_moody_krea2_mix_v3_uncensored_fp8",
        remote_profile_id: "colab-1",
        positive_prompt: "A candid photograph of a young woman by a sunlit cafe window, warm morning light.",
        settings: expect.objectContaining({ width: 896, height: 1152, steps: 8, cfg: 1 }),
      });
    });

    // Verify results panel accepts Krea 2 runs instead of rejecting as non-MOSS
    await waitFor(() => expect(screen.getByAltText("Krea 2 生成结果 1")).toBeTruthy());
    expect(screen.queryByText(/没有找到匹配的 MOSS 任务/)).toBeNull();
  });
});
