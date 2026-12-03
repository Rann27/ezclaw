import type { EndpointDto, ModelListResponse } from "@ezclaw/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestContext, type TestContext } from "./testing/harness.js";
import { startMockProvider, type MockProvider } from "./testing/mockProvider.js";

let mock: MockProvider;
let ctx: TestContext;

beforeAll(async () => {
  mock = await startMockProvider();
});
afterAll(() => mock.close());
beforeEach(() => {
  ctx = createTestContext();
  mock.requests.length = 0;
});
afterEach(async () => {
  await ctx.dispose();
});

const post = (body: unknown) => ({ method: "POST", body: JSON.stringify(body) });

describe("image input from xAI's language model list", () => {
  it("marks models that take images, matching by id or alias, and leaves the rest as text", async () => {
    const ep = await ctx.json<EndpointDto>(
      "/api/endpoints",
      post({ name: "xAI mock", presetId: "xai", protocol: "openai-chat", baseUrl: `${mock.url}/v1`, auth: { type: "bearer" }, apiKey: "sk-test-xai-0001" }),
    );
    await ctx.json(`/api/endpoints/${ep.id}/test`, post({}));
    expect(mock.requests.some((r) => r.path === "/v1/language-models")).toBe(true);
    const models = (await ctx.json<ModelListResponse>("/api/models")).models.filter((m) => m.endpointId === ep.id);
    const byId = Object.fromEntries(models.map((m) => [m.modelId, m.summary.inputModalities]));
    expect(byId.echo).toEqual(["text", "image"]);
    expect(byId.think).toEqual(["text"]);
  });

  it("is not asked of other providers", async () => {
    const ep = await ctx.json<EndpointDto>("/api/endpoints", post({ name: "Plain", presetId: "custom", protocol: "openai-chat", baseUrl: `${mock.url}/v1`, auth: { type: "bearer" }, apiKey: "sk-test-xai-0002" }));
    await ctx.json(`/api/endpoints/${ep.id}/test`, post({}));
    expect(mock.requests.some((r) => r.path === "/v1/language-models")).toBe(false);
  });
});
