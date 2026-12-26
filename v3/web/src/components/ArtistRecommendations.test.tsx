import {useState} from "react";
import {fireEvent, render, screen, waitFor} from "@testing-library/react";
import {MemoryRouter} from "react-router-dom";
import {beforeEach, afterEach, expect, it, vi} from "vitest";
import {ArtistRecommendations, artistSeeds} from "./ArtistRecommendations";
const artist = {name: "artist_one", render_name: "@artist one", post_count: 1234, sources: ["scenery"], hit_count: 1};
beforeEach(() => {localStorage.clear(); sessionStorage.setItem("anima-v3-session", "test");});
afterEach(() => vi.restoreAllMocks());
function Harness() {const [selected, setSelected] = useState(["kept_artist"]); return <MemoryRouter><ArtistRecommendations prompt="scenery, (watercolor:1.2), @existing" selected={selected} disabled={false} onChange={setSelected} /></MemoryRouter>;}
it("loads only on demand and preserves selected artists across all ranking modes", async () => {
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async url => new Response(JSON.stringify(String(url).includes("/settings/") ? {ranking: "tag_fit"} : {items: [artist]})));
  render(<Harness />);
  expect(fetchMock).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", {name: "画师推荐（可选）"}));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", {name: "刷新画师推荐"}));
  fireEvent.click(await screen.findByRole("button", {name: "加入画面要求"}));
  expect(screen.getByRole("button", {name: "移除画师 kept_artist"})).toBeInTheDocument();
  for (const mode of ["volume", "balanced"]) {
    fireEvent.change(screen.getByRole("combobox", {name: "推荐模式"}), {target: {value: mode}});
    await screen.findByRole("button", {name: "已加入"});
    expect(screen.getByRole("button", {name: "移除画师 artist_one"})).toBeInTheDocument();
  }
  const requests = fetchMock.mock.calls.filter(call => String(call[0]).endsWith("/recommend"));
  expect(requests.map(call => JSON.parse(String(call[1]?.body)).ranking)).toEqual(["tag_fit", "volume", "balanced"]);
  expect(JSON.parse(String(requests[0][1]?.body)).tags).toEqual(["scenery", "watercolor"]);
  expect(localStorage.getItem("anima-workbench-artist-ranking")).toBe("balanced");
  fireEvent.click(screen.getByRole("button", {name: "画师推荐（可选）"}));
  fireEvent.click(screen.getByRole("button", {name: "画师推荐（可选）"}));
  expect(screen.getByRole("button", {name: "移除画师 artist_one"})).toBeInTheDocument();
});
it("ignores a superseded response when switching modes during a query", async () => {
  localStorage.setItem("anima-workbench-artist-ranking", "tag_fit");
  let finish: (value: Response) => void = () => {};
  vi.spyOn(globalThis, "fetch").mockImplementationOnce(() => new Promise(resolve => {finish = resolve;}))
    .mockResolvedValue(new Response(JSON.stringify({items: [{...artist, name: "new_artist", render_name: "@new"}]})));
  render(<Harness />);
  fireEvent.click(screen.getByRole("button", {name: "画师推荐（可选）"}));
  fireEvent.click(screen.getByRole("button", {name: "刷新画师推荐"}));
  fireEvent.change(screen.getByRole("combobox", {name: "推荐模式"}), {target: {value: "balanced"}});
  await screen.findByText("@new");
  finish(new Response(JSON.stringify({items: [artist]})));
  await waitFor(() => expect(screen.queryByText("@artist one")).not.toBeInTheDocument());
  expect(screen.getByText("@new")).toBeInTheDocument();
});
it("invalidates recommendations when seed tags change and never calls the API with too many tags", async () => {
  localStorage.setItem("anima-workbench-artist-ranking", "tag_fit");
  const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({items: [artist]})));
  render(<Harness />); fireEvent.click(screen.getByRole("button", {name: "画师推荐（可选）"}));
  fireEvent.click(screen.getByRole("button", {name: "刷新画师推荐"}));
  await screen.findByText("@artist one");
  fireEvent.change(screen.getByLabelText("推荐依据标签"), {target: {value: Array.from({length: 51}, (_, i) => `tag_${i}`).join(",")}});
  expect(screen.queryByText("@artist one")).not.toBeInTheDocument();
  expect(screen.getByRole("button", {name: "刷新画师推荐"})).toBeDisabled();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
it("only parses explicit tag boundaries and excludes existing artist and LoRA directives", () => {
  expect(artistSeeds("scenery, scenery; (flower:1.1), @a, <lora:x:1>, girl by a window")).toEqual(["scenery", "flower", "girl_by_a_window"]);
});

it("reads natural prompt phrases asynchronously for review without automatically recommending", async () => {
  localStorage.setItem("anima-workbench-artist-ranking", "tag_fit");
  const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({tags: ["scenery", "watercolor_(medium)"], truncated: false})));
  render(<MemoryRouter><ArtistRecommendations prompt="A watercolor scene overlooking a flower garden." selected={["kept_artist"]} disabled={false} onChange={vi.fn()} /></MemoryRouter>);
  fireEvent.click(screen.getByRole("button", {name: "画师推荐（可选）"}));
  expect(fetchMock).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", {name: "读取当前提示词标签"}));
  await waitFor(() => expect(screen.getByLabelText("推荐依据标签")).toHaveValue("scenery, watercolor_(medium)"));
  expect(screen.getByText(/词库短语匹配找到 2 个标签/)).toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(String(fetchMock.mock.calls[0][0])).toBe("/api/v3/tags/from-prompt");
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({prompt: "A watercolor scene overlooking a flower garden.", limit: 50});
  expect(screen.getByRole("button", {name: "移除画师 kept_artist"})).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("推荐依据标签"), {target: {value: "flower, scenery"}});
  expect(screen.getByLabelText("推荐依据标签")).toHaveValue("flower, scenery");
});

it("auto-syncs seed tags when main prompt changes unless manually overridden", async () => {
  localStorage.setItem("anima-workbench-artist-ranking", "tag_fit");
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({items: [artist]})));
  const {rerender} = render(
    <MemoryRouter><ArtistRecommendations prompt="scenery, moonlight" selected={[]} disabled={false} onChange={vi.fn()} /></MemoryRouter>,
  );
  fireEvent.click(screen.getByRole("button", {name: "画师推荐（可选）"}));
  expect(screen.getByLabelText("推荐依据标签")).toHaveValue("scenery, moonlight");

  // Main prompt edited -> auto-syncs without manual click
  rerender(
    <MemoryRouter><ArtistRecommendations prompt="cyberpunk, neon_city, rain" selected={[]} disabled={false} onChange={vi.fn()} /></MemoryRouter>,
  );
  await waitFor(() => expect(screen.getByLabelText("推荐依据标签")).toHaveValue("cyberpunk, neon_city, rain"));

  // Manual override in textarea is preserved when main prompt changes again
  fireEvent.change(screen.getByLabelText("推荐依据标签"), {target: {value: "custom_tag"}});
  rerender(
    <MemoryRouter><ArtistRecommendations prompt="forest, sunlight" selected={[]} disabled={false} onChange={vi.fn()} /></MemoryRouter>,
  );
  expect(screen.getByLabelText("推荐依据标签")).toHaveValue("custom_tag");
  expect(screen.getByText(/提示词已变化，推荐依据仍保留/)).toBeInTheDocument();
});
