// 验证原版更新卡片的状态、轮询及管理员确认流程。
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { confirmDialog } from "@subboost/ui/components/ui/confirm-dialog";
import type { WebUpdateStatus } from "@local/lib/web-update";
import { LocalUpdateCard } from "./local-update-card";

const mocks = vi.hoisted(() => ({
  useState: vi.fn(),
  useEffect: vi.fn(),
  button: vi.fn((props: React.ComponentProps<"button">) => React.createElement("button", props)),
}));

vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState: mocks.useState,
  useEffect: mocks.useEffect,
}));
vi.mock("@subboost/ui/components/ui/button", () => ({ Button: mocks.button }));
vi.mock("@subboost/ui/components/ui/confirm-dialog", () => ({ confirmDialog: vi.fn() }));

const available = {
  currentVersion: "1.0.0", latestVersion: "1.1.0", hasUpdate: true,
  releaseUrl: "https://github.com/SubBoost/subboost/releases/tag/v1.1.0",
};

/**
 * 渲染指定更新状态并暴露 UI 状态接收器，供模拟 HTTP 与事件测试使用。
 * @param status 宿主机的当前更新状态，null 表示正在加载。
 * @param release 版本检查结果，null 表示尚未取得。
 * @returns DOM 标记与状态接收器；组件渲染错误原样抛出。
 */
function renderCard(status: WebUpdateStatus | null, release: typeof available | null) {
  const setStatus = vi.fn();
  const setRelease = vi.fn();
  const setError = vi.fn();
  mocks.useState
    .mockReturnValueOnce([status, setStatus])
    .mockReturnValueOnce([release, setRelease])
    .mockReturnValueOnce(["", setError])
    .mockReturnValueOnce([false, vi.fn()]);
  const html = renderToStaticMarkup(React.createElement(LocalUpdateCard));
  return { html, setStatus, setRelease, setError };
}

describe("local update card", () => {
  beforeEach(() => vi.resetAllMocks());
  afterEach(() => vi.unstubAllGlobals());

  it("shows the loading state, then the manual command when web updates are disabled", () => {
    expect(renderCard(null, null).html).toContain("正在检查更新");
    const { html } = renderCard("disabled", available);
    expect(html).toContain("subboost update");
    expect(html).toContain(available.releaseUrl);
    expect(mocks.button).not.toHaveBeenCalled();
  });

  it("hides the action when already up to date and disables it while an update is running", () => {
    expect(renderCard("idle", { ...available, hasUpdate: false }).html).toContain("1.0.0");
    expect(mocks.button).not.toHaveBeenCalled();
    expect(renderCard("running", available).html).toContain("正在备份和更新");
    expect(mocks.button.mock.lastCall?.[0].disabled).toBe(true);
  });

  /** 空闲时同时加载宿主机状态与版本，但不持续轮询。 */
  it("loads the release when the host is idle without starting a poll", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(Response.json({ status: "idle" }))
      .mockResolvedValueOnce(Response.json(available));
    const setInterval = vi.fn();
    const clearInterval = vi.fn();
    vi.stubGlobal("fetch", request);
    vi.stubGlobal("window", { setInterval, clearInterval });
    const { setStatus, setRelease } = renderCard(null, null);
    const cleanup = mocks.useEffect.mock.lastCall![0]() as () => void;
    try {
      await vi.waitFor(() => expect(setRelease).toHaveBeenCalledWith(available));
      expect(setStatus).toHaveBeenCalledWith("idle");
      expect(request.mock.calls.map(([url]) => url)).toEqual(["/api/settings/web-update", "/api/releases/latest"]);
      expect(setInterval).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  /** 更新重启暂时断线时保持轮询，卸载必须中止请求并清理定时器。 */
  it("continues polling across a host restart and stops polling on cleanup", async () => {
    const offline = vi.fn().mockRejectedValueOnce(new Error("Restarting"))
      .mockResolvedValueOnce(Response.json({ status: "running" }));
    const setInterval = vi.fn<(poll: () => void, delay: number) => number>().mockReturnValue(1);
    const clearInterval = vi.fn();
    vi.stubGlobal("fetch", offline);
    vi.stubGlobal("window", { setInterval, clearInterval });
    const { setStatus, setError } = renderCard("queued", available);
    const cleanup = mocks.useEffect.mock.lastCall![0]() as () => void;
    const signal = offline.mock.calls[0][1].signal;
    try {
      await Promise.resolve();
      expect(setError).not.toHaveBeenCalled();
      const [poll] = setInterval.mock.lastCall!;
      poll();
      await vi.waitFor(() => expect(setStatus).toHaveBeenCalledWith("running"));
      expect(offline.mock.calls.map(([url]) => url)).toEqual(["/api/settings/web-update", "/api/settings/web-update"]);
    } finally {
      cleanup();
    }
    expect(clearInterval).toHaveBeenCalledWith(1);
    expect(signal.aborted).toBe(true);
  });

  /** 初次请求失败会显示可读错误并提示管理员刷新。 */
  it("shows a retry hint when the initial update status cannot be loaded", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 503 })));
    vi.stubGlobal("window", { clearInterval: vi.fn() });
    const { setError } = renderCard(null, null);
    const cleanup = mocks.useEffect.mock.lastCall![0]() as () => void;
    try {
      await vi.waitFor(() => expect(setError).toHaveBeenCalledWith("无法加载更新状态，请刷新重试。"));
    } finally {
      cleanup();
    }
  });

  /** 管理员取消确认时，界面不得向宿主机排队。 */
  it("does not queue an update after cancelling the confirmation", async () => {
    vi.mocked(confirmDialog).mockResolvedValue(false);
    const post = vi.fn();
    vi.stubGlobal("fetch", post);
    renderCard("idle", available);
    const button = mocks.button.mock.lastCall![0];
    button.onClick!({} as React.MouseEvent<HTMLButtonElement>);
    await Promise.resolve();
    expect(confirmDialog).toHaveBeenCalledWith(expect.objectContaining({ title: "确认更新 SubBoost" }));
    expect(post).not.toHaveBeenCalled();
  });

  it.each([202, 409, 503])("handles HTTP %i after the administrator confirms", async (code) => {
    vi.mocked(confirmDialog).mockResolvedValue(true);
    const post = vi.fn().mockResolvedValue(new Response(null, { status: code }));
    vi.stubGlobal("fetch", post);
    const { setStatus, setError } = renderCard("idle", available);
    const button = mocks.button.mock.lastCall![0];
    expect(button.disabled).toBe(false);
    button.onClick!({} as React.MouseEvent<HTMLButtonElement>);
    await vi.waitFor(() => {
      if (code === 503) expect(setError).toHaveBeenCalledWith("无法确认更新请求，请刷新查看状态。");
      else expect(setStatus).toHaveBeenCalledWith("queued");
    });
    expect(post).toHaveBeenCalledWith("/api/settings/web-update", { method: "POST" });
  });
});
