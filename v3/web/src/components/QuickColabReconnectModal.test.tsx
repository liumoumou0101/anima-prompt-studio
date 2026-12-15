import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QuickColabReconnectModal } from "./QuickColabReconnectModal";
import { COLAB_RECONNECTED_EVENT, parseQuickConnectionInput } from "../lib/colabReconnect";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("parseQuickConnectionInput", () => {
  it("parses JSON bundle and two-line URL + Bearer token text", () => {
    const json = '{"protocol":"comfyui-http","base_url":"https://abc.trycloudflare.com","api_key":"secret-123"}';
    expect(parseQuickConnectionInput(json)).toMatchObject({
      kind: "json",
      detectedUrl: "https://abc.trycloudflare.com",
      hasEmbeddedKey: true,
    });

    const twoLines = "https://xyz.trycloudflare.com\nAuthorization: Bearer my-super-secret-token";
    expect(parseQuickConnectionInput(twoLines)).toMatchObject({
      kind: "url_and_key",
      connectionText: "https://xyz.trycloudflare.com",
      apiKey: "my-super-secret-token",
      hasEmbeddedKey: true,
    });
  });
});

describe("QuickColabReconnectModal", () => {
  it("defaults to updating the existing HTTP profile, tests connection, refreshes catalog, and broadcasts event", async () => {
    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    const reconnected: string[] = [];
    const listener = (event: Event) => {
      const id = (event as CustomEvent<{ profileId?: string }>).detail?.profileId;
      if (id) reconnected.push(id);
    };
    window.addEventListener(COLAB_RECONNECTED_EVENT, listener);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method || "GET";
      const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, body });

      if (url === "/api/v3/settings/remote-profiles") {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: "colab-existing",
                display_name: "Colab 主力机",
                connection_type: "http",
                enabled: true,
                connection_ready: true,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/v3/settings/temporary-connections/import") {
        return new Response(
          JSON.stringify({
            id: "colab-existing",
            display_name: "Colab 主力机",
            connection_type: "http",
            enabled: true,
            connection_ready: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/test-connection")) {
        return new Response(
          JSON.stringify({ ok: true, devices: ["Tesla T4"], queue_running: 0, queue_pending: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/model-catalog/refresh")) {
        return new Response(
          JSON.stringify({
            status: "ready",
            items: [
              { id: "krea2_turbo_int8", ready: true },
              { id: "anima_turbo_v1_2", ready: true },
              { id: "krea2_raw_int8", ready: false },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    try {
      render(<QuickColabReconnectModal open onClose={vi.fn()} />);

      const select = (await screen.findByLabelText("更新目标连接")) as HTMLSelectElement;
      await waitFor(() => expect(select.value).toBe("colab-existing"));

      const bundle = '{"protocol":"comfyui-http","base_url":"https://fast.trycloudflare.com","api_key":"tok-999"}';
      fireEvent.change(screen.getByLabelText("粘贴 Colab 连接包"), { target: { value: bundle } });
      expect(screen.getByText(/已识别地址：https:\/\/fast\.trycloudflare\.com · 已包含访问密钥/)).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "立即重连并刷新目录" }));

      await waitFor(() => expect(screen.getByText(/重连成功 · Colab 主力机/)).toBeTruthy());
      expect(screen.getByText(/Tesla T4 · 云端已就绪 2 \/ 3 款模型/)).toBeTruthy();
      expect(reconnected).toEqual(["colab-existing"]);

      const importCall = calls.find((c) => c.url === "/api/v3/settings/temporary-connections/import");
      expect(importCall?.body).toMatchObject({
        connection_text: bundle,
        target_profile_id: "colab-existing",
        display_name: "Colab 主力机",
      });
      expect(calls.some((c) => c.url.includes("/colab-existing/test-connection?inspect_templates=true"))).toBe(true);
      expect(calls.some((c) => c.url.endsWith("/colab-existing/model-catalog/refresh"))).toBe(true);
    } finally {
      window.removeEventListener(COLAB_RECONNECTED_EVENT, listener);
    }
  });
});
