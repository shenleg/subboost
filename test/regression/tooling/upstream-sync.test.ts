// 把同步工作流的同一套行为测试纳入原版 Vitest 与 V8 覆盖率门禁。
import { beforeEach, expect, it, vi } from "vitest";
import { openSyncPr, publishSync } from "../../../scripts/upstream-sync/publish.mjs";
import "../../../scripts/upstream-sync/plan.test.mjs";
import "../../../scripts/upstream-sync/publish.test.mjs";

const githubCli = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    // Git 规划仍用真实的临时仓库；GitHub 进程则始终替换，测试不得写远端。
    spawnSync: (command: string, ...args: unknown[]) => command === "gh"
      ? githubCli(...args)
      : Reflect.apply(actual.spawnSync, undefined, [command, ...args]),
  };
});

const repo = "fixture/subboost";
const base = "a".repeat(40);
const upstream = "b".repeat(40);

beforeEach(() => githubCli.mockReset());

/** 默认 PR 查找只读取目标仓库，解析 CLI 的 JSON 响应。 */
it("默认发布传输通过 gh 查询开放的同步 PR", () => {
  const pr = { head: { ref: "automation/upstream-sync/previous", repo: { full_name: repo } } };
  githubCli.mockReturnValue({ status: 0, stdout: JSON.stringify([pr]) });
  expect(openSyncPr(repo)).toEqual(pr);
  expect(githubCli).toHaveBeenCalledExactlyOnceWith(
    ["api", "--method", "GET", `repos/${repo}/pulls?state=open&base=main&per_page=100&page=1`],
    expect.objectContaining({ encoding: "utf8", input: undefined }),
  );
});

/** 需要接手时，默认传输把工单 JSON 从 stdin 交给 CLI，不调用推送。 */
it("默认发布传输把接手报告交给 gh 的 JSON 输入", () => {
  const url = `https://github.com/${repo}/issues/1`;
  githubCli.mockReturnValueOnce({ status: 0, stdout: "[]" })
    .mockReturnValueOnce({ status: 0, stdout: JSON.stringify({ html_url: url }) });
  const push = vi.fn();
  const plan = { state: "blocked", base, upstream, reason: "需要核对契约" };
  expect(publishSync({ repo, plan, gate: "skipped", runUrl: "" }, { getMain: () => base, push })).toContain(url);
  const [args, options] = githubCli.mock.lastCall!;
  expect(args).toEqual(["api", "--method", "POST", `repos/${repo}/issues`, "--input", "-"]);
  expect(JSON.parse(options.input)).toMatchObject({ title: "上游同步需要人工接手", body: expect.stringContaining(plan.reason) });
  expect(push).not.toHaveBeenCalled();
});

/** 无法访问 GitHub 时，不应把失败当成没有开放的 PR。 */
it("区分 gh 无法启动和远端命令返回错误", () => {
  const missing = Object.assign(new Error("gh not found"), { code: "ENOENT" });
  githubCli.mockReturnValueOnce({ error: missing }).mockReturnValueOnce({ status: 1, stderr: " unavailable\n" });
  expect(() => openSyncPr(repo)).toThrow(missing);
  expect(() => openSyncPr(repo)).toThrow("GitHub API 请求失败：unavailable");
});
