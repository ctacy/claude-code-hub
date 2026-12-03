import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  orderBy: vi.fn(),
  isCircuitOpen: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock("@/drizzle/db", () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ orderBy: mocks.orderBy }) }) }),
  },
}));

vi.mock("@/lib/circuit-breaker", () => ({
  isCircuitOpen: mocks.isCircuitOpen,
}));

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { type PickedProvider, pickInternalLlmProvider } from "@/lib/internal-llm/pick-provider";

function candidate(id: number, url = `https://p${id}.example.com`): PickedProvider {
  return { id, name: `p${id}`, url, key: `sk-${id}`, providerType: "claude" };
}

describe("pickInternalLlmProvider", () => {
  const openCircuits = new Set<number>();
  const deadUrls = new Set<string>();

  beforeEach(() => {
    openCircuits.clear();
    deadUrls.clear();
    mocks.isCircuitOpen.mockImplementation(async (id: number) => openCircuits.has(id));
    mocks.fetch.mockImplementation(async (url: string) => {
      if ([...deadUrls].some((dead) => url.startsWith(dead))) {
        throw new Error("ECONNREFUSED");
      }
      // 任何 HTTP 状态码（含 401）都视为可达
      return new Response(null, { status: 401 });
    });
    vi.stubGlobal("fetch", mocks.fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("返回第一个通过熔断与探活检查的候选", async () => {
    mocks.orderBy.mockResolvedValue([candidate(1), candidate(2)]);

    const result = await pickInternalLlmProvider();

    expect(result.provider?.id).toBe(1);
    expect(result.rejected).toEqual([]);
    expect(mocks.fetch).toHaveBeenCalledWith(
      "https://p1.example.com/v1/models",
      expect.objectContaining({ method: "HEAD" })
    );
  });

  it("跳过熔断打开与探活失败的候选并逐一报告，且不受 3 次上限限制", async () => {
    openCircuits.add(1);
    openCircuits.add(3);
    deadUrls.add("https://p2.example.com");
    deadUrls.add("https://p4.example.com");
    mocks.orderBy.mockResolvedValue([1, 2, 3, 4, 5].map((id) => candidate(id)));

    const result = await pickInternalLlmProvider();

    expect(result.provider?.id).toBe(5);
    expect(result.rejected).toEqual([
      { id: 1, name: "p1", providerType: "claude", reason: "circuit_open" },
      { id: 2, name: "p2", providerType: "claude", reason: "ping_failed" },
      { id: 3, name: "p3", providerType: "claude", reason: "circuit_open" },
      { id: 4, name: "p4", providerType: "claude", reason: "ping_failed" },
    ]);
    // 熔断打开的候选不应被探活
    expect(mocks.fetch).toHaveBeenCalledTimes(3);
  });

  it("候选全部不可用时返回 null 与完整的跳过清单（不含 key）", async () => {
    openCircuits.add(1);
    deadUrls.add("https://p2.example.com/");
    mocks.orderBy.mockResolvedValue([candidate(1), candidate(2, "https://p2.example.com/")]);

    const result = await pickInternalLlmProvider([9], ["claude"], "summary");

    expect(result.provider).toBeNull();
    expect(result.rejected.map((r) => r.reason)).toEqual(["circuit_open", "ping_failed"]);
    for (const r of result.rejected) {
      expect(r).not.toHaveProperty("key");
    }
    // url 以 / 结尾时不重复斜杠
    expect(mocks.fetch).toHaveBeenCalledWith("https://p2.example.com/v1/models", expect.anything());
  });

  it("没有候选时返回 null 且无跳过记录", async () => {
    mocks.orderBy.mockResolvedValue([]);

    const result = await pickInternalLlmProvider();

    expect(result).toEqual({ provider: null, rejected: [] });
    expect(mocks.isCircuitOpen).not.toHaveBeenCalled();
  });

  it("熔断状态读取异常时按未熔断处理（Fail Open）", async () => {
    mocks.isCircuitOpen.mockRejectedValue(new Error("redis down"));
    mocks.orderBy.mockResolvedValue([candidate(1)]);

    const result = await pickInternalLlmProvider();

    expect(result.provider?.id).toBe(1);
    expect(result.rejected).toEqual([]);
  });
});
