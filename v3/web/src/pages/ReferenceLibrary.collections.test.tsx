import {act, cleanup, fireEvent, render, screen, waitFor, within} from "@testing-library/react";
import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {ReferenceLibrary} from "./ReferenceLibrary";
import {emptyRequirements} from "../lib/conversation";

const notes = {external_prompt: "", user_notes: "", source_url: ""};
const examples = [
  {id: "ref", title: "社区水彩", origin: "research_import"},
  {id: "official", title: "内置木刻", origin: "official"},
  {id: "mine", title: "我的湖边小屋", origin: "gallery_keep"},
].map(item => ({...item, revision: 1, source_version: "1", notes, requirements: emptyRequirements(),
  requirements_valid: true, ingest_state: "ready", provenance: {positive: "lake"}}));
let listUrls: URL[];

beforeEach(() => {
  localStorage.clear(); sessionStorage.setItem("anima-v3-session", "test"); listUrls = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname.endsWith("/facets")) return Response.json({models: ["anima-base-v1.0"], artists: []});
    if (url.pathname.endsWith("/sync-local")) return Response.json({status: "idle"});
    if (init?.method === "POST") return Response.json(examples[2]);
    if (url.pathname === "/api/v3/reference-examples") {
      listUrls.push(url);
      const collection = url.searchParams.get("collection");
      const items = examples.filter(item => !collection || (collection === "reference") === ["official", "research_import"].includes(item.origin));
      return Response.json({items, total: items.length, next_cursor: null, official_pack: {ready: true}});
    }
    return Response.json(examples.find(item => url.pathname.endsWith("/" + item.id)));
  });
});
afterEach(() => {cleanup(); vi.restoreAllMocks();});

it("separates reference material from saved cases and supports keyboard tab switching", async () => {
  render(<ReferenceLibrary standalone />);
  const reference = screen.getByRole("tab", {name: "参考资料"});
  const mine = screen.getByRole("tab", {name: "我的案例"});
  expect(reference).toHaveAttribute("aria-selected", "true");
  await screen.findByRole("button", {name: /社区水彩/});
  expect(screen.queryByRole("button", {name: /我的湖边小屋/})).toBeNull();
  expect(listUrls.at(-1)?.searchParams.get("collection")).toBe("reference");
  fireEvent.keyDown(reference, {key: "ArrowRight"});
  await screen.findByRole("button", {name: /我的湖边小屋/});
  expect(mine).toHaveFocus();
  expect(mine).toHaveAttribute("aria-selected", "true");
  expect(screen.queryByRole("button", {name: /社区水彩/})).toBeNull();
  expect(within(screen.getByRole("tabpanel", {name: "我的案例"})).getByRole("button", {name: /我的湖边小屋/})).toBeInTheDocument();
});

it("remembers the selected tab, retains shared filters, and clears filters within the tab", async () => {
  const mounted = render(<ReferenceLibrary standalone />);
  await screen.findByRole("option", {name: "anima-base-v1.0"});
  fireEvent.change(screen.getByLabelText("参考模型"), {target: {value: "anima-base-v1.0"}});
  fireEvent.change(screen.getByLabelText("案例来源"), {target: {value: "research_import"}});
  fireEvent.click(screen.getByRole("tab", {name: "我的案例"}));
  await waitFor(() => expect(listUrls.at(-1)?.searchParams.get("collection")).toBe("mine"));
  expect(screen.getByLabelText("参考模型")).toHaveValue("anima-base-v1.0");
  expect(screen.getByLabelText("案例来源")).toHaveValue("");
  fireEvent.click(screen.getByRole("button", {name: "清除筛选"}));
  await waitFor(() => expect(listUrls.at(-1)?.searchParams.has("model")).toBe(false));
  expect(listUrls.at(-1)?.searchParams.get("collection")).toBe("mine");
  mounted.unmount();
  render(<ReferenceLibrary standalone />);
  expect(screen.getByRole("tab", {name: "我的案例"})).toHaveAttribute("aria-selected", "true");
});

it("opens a saved case in My Cases even when reference material was selected", async () => {
  render(<ReferenceLibrary standalone exampleId="mine" />);
  await screen.findByRole("heading", {name: "我的湖边小屋"});
  expect(screen.getByRole("tab", {name: "我的案例"})).toHaveAttribute("aria-selected", "true");
  await waitFor(() => expect(listUrls.at(-1)?.searchParams.get("collection")).toBe("mine"));
  expect(screen.getByRole("button", {name: /我的湖边小屋.*已有要求/})).toHaveAttribute("aria-pressed", "true");
});

it("preserves unsaved case edits and only switches tabs once they are saved", async () => {
  render(<ReferenceLibrary standalone exampleId="mine" />);
  const input = await screen.findByLabelText("我的笔记");
  fireEvent.change(input, {target: {value: "未保存的画风笔记"}});
  const reference = screen.getByRole("tab", {name: "参考资料"});
  expect(reference).toBeDisabled();
  fireEvent.click(reference);
  expect(input).toHaveValue("未保存的画风笔记");
  expect(screen.getByRole("tab", {name: "我的案例"})).toHaveAttribute("aria-selected", "true");
  fireEvent.change(input, {target: {value: ""}});
  fireEvent.click(reference);
  await screen.findByRole("button", {name: /社区水彩/});
  expect(screen.queryByRole("heading", {name: "我的湖边小屋"})).toBeNull();
});

it("places an uploaded reference in My Cases and clears filters that could hide it", async () => {
  render(<ReferenceLibrary standalone />);
  await screen.findByRole("option", {name: "anima-base-v1.0"});
  fireEvent.change(screen.getByLabelText("参考模型"), {target: {value: "anima-base-v1.0"}});
  fireEvent.click(screen.getByText("添加参考图"));
  fireEvent.change(screen.getByLabelText("图片标题"), {target: {value: "我的湖边小屋"}});
  fireEvent.change(screen.getByLabelText("参考图片"), {target: {files: [new File(["test"], "lake.png", {type: "image/png"})]}});
  fireEvent.click(screen.getByRole("button", {name: "保存参考图"}));
  await screen.findByRole("heading", {name: "我的湖边小屋"});
  expect(screen.getByRole("tab", {name: "我的案例"})).toHaveAttribute("aria-selected", "true");
  expect(screen.getByLabelText("参考模型")).toHaveValue("");
});

it("opens a personal copy of an official example in My Cases", async () => {
  render(<ReferenceLibrary standalone exampleId="official" />);
  fireEvent.click(await screen.findByRole("button", {name: "复制为我的参考"}));
  await screen.findByRole("heading", {name: "我的湖边小屋"});
  expect(screen.getByRole("tab", {name: "我的案例"})).toHaveAttribute("aria-selected", "true");
});

it("ignores a delayed deep link after the user deliberately switches tabs", async () => {
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => {finish = resolve;});
  const normalFetch = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((input, init) => String(input).endsWith("/official") ? pending : normalFetch(input, init));
  render(<ReferenceLibrary standalone exampleId="official" />);
  fireEvent.click(screen.getByRole("tab", {name: "我的案例"}));
  await screen.findByRole("button", {name: /我的湖边小屋/});
  fireEvent.change(screen.getByLabelText("搜索收藏"), {target: {value: "小屋"}});
  await act(async () => finish(Response.json(examples[1])));
  expect(screen.getByRole("tab", {name: "我的案例"})).toHaveAttribute("aria-selected", "true");
  expect(screen.getByLabelText("搜索收藏")).toHaveValue("小屋");
  expect(screen.queryByRole("heading", {name: "内置木刻"})).toBeNull();
});
