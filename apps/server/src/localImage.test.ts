import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AssetDto, CatalogResponse, LocalImageStatus, ModelDto, ModelListResponse, RequestLogResponse, RunEvent, SendMessageResponse, ThreadDetailDto } from "@ezclaw/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { localEditSeed } from "./provider/image.js";
import { collectRun, createTestContext, type TestContext } from "./testing/harness.js";
import { makePng } from "./testing/mockImages.js";

let ctx: TestContext;
let engineDir: string;
let modelDir: string;

beforeEach(() => {
  ctx = createTestContext();
  engineDir = join(ctx.tmp, "engine");
  modelDir = join(ctx.tmp, "model");
  mkdirSync(join(engineDir, "bin"), { recursive: true });
  mkdirSync(modelDir, { recursive: true });
  writeFileSync(join(engineDir, "bin", "sd-server.exe"), "x");
  for (const f of ["NoctQA_int8.safetensors", "other-qwen.gguf", "rusak.safetensors", "qwen3vl_8b_int8.safetensors", "qwen_image_2.1_vae_bf16.safetensors", "turbo_lora.safetensors"]) writeFileSync(join(modelDir, f), "x");
});
afterEach(async () => {
  await ctx.dispose();
});

const post = (body: unknown) => ({ method: "POST", body: JSON.stringify(body) });
const put = (body: unknown) => ({ method: "PUT", body: JSON.stringify(body) });
const setup = async () => {
  const status = await ctx.json<LocalImageStatus>("/api/local-image", put({ engineDir, modelDir }));
  const models = (await ctx.json<ModelListResponse>("/api/models")).models.filter((m) => m.endpointId === status.endpointId);
  return { status, models, noct: models.find((m) => m.modelId === "NoctQA_int8") as ModelDto, other: models.find((m) => m.modelId === "other-qwen") as ModelDto };
};
const thread = (mode: "image" | "edit", modelId: string) => ctx.json<ThreadDetailDto>("/api/threads", post({ mode, modelId }));
const generate = async (modelId: string, text: string, params: Record<string, unknown> = {}) => {
  const t = await thread("image", modelId);
  return { t, res: await ctx.json<SendMessageResponse>(`/api/threads/${t.id}/images`, post({ text, modelId, params })) };
};
const message = async (threadId: string, id: string | null) => (await ctx.json<ThreadDetailDto>(`/api/threads/${threadId}`)).messages.find((m) => m.id === id)!;
const bodies = async (messageId: string | null) => (await ctx.json<RequestLogResponse>(`/api/messages/${messageId}/request-logs`)).logs.map((l) => l.requestBody as Record<string, unknown> & { sample_params: { sample_steps: number; guidance: { txt_cfg: number } } });

describe("local image engine", () => {
  it("finds the files, makes one model per diffusion file, and keeps the preset out of the endpoint dialog", async () => {
    const { status, models } = await setup();
    expect(status.detected).toMatchObject({ problems: [], vision: null });
    expect(status.detected!.textEncoder).toContain("qwen3vl_8b");
    expect(models.map((m) => [m.modelId, m.kind]).sort()).toEqual([
      ["NoctQA_int8", "image"],
      ["other-qwen", "image"],
      ["rusak", "image"],
    ]);
    expect((await ctx.json<CatalogResponse>("/api/catalog")).presets.some((p) => p.id === "sdcpp")).toBe(false);
    // Nothing runs until it is needed, and the endpoint's own test does not start it either.
    const test = await ctx.json<{ ok: boolean }>(`/api/endpoints/${status.endpointId}/test`, post({}));
    expect(test.ok).toBe(true);
    expect((await ctx.json<LocalImageStatus>("/api/local-image")).running).toBeNull();
  });

  it("says what is missing instead of saving half a setup", async () => {
    const res = await ctx.req("/api/local-image", put({ engineDir: modelDir, modelDir: engineDir }));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("sd-server tidak ditemukan");
    expect((await ctx.json<LocalImageStatus>("/api/local-image")).config).toBeNull();
  });

  it("makes pictures one at a time with progress, known seeds and the chosen speed", async () => {
    const { noct } = await setup();
    const { t, res } = await generate(noct.id, "kucing", { n: 2, quality: "biasa", aspectRatio: "16:9", seed: 5 });
    const events = await collectRun(ctx, res.runId);
    expect(events.at(-1)).toMatchObject({ type: "done", status: "complete" });
    expect(events.some((e) => e.type === "image_slot" && e.progress !== undefined && e.detail?.startsWith("Melukis"))).toBe(true);
    const msg = await message(t.id, res.assistantMessageId);
    expect(msg.parts.map((p) => p.type === "image" && p.seed)).toEqual([5, 6]);
    const sent = await bodies(res.assistantMessageId);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ width: 1376, height: 768, seed: 5, sample_params: { sample_steps: 25, guidance: { txt_cfg: 4 } } });
    expect((await ctx.json<LocalImageStatus>("/api/local-image")).running).toEqual({ modelId: "NoctQA_int8", busy: false });
  });

  it("edits at the source's shape and never with the seed that was asked for", async () => {
    const { noct } = await setup();
    const png = makePng(3, 1024);
    const asset = (await (await ctx.req("/api/assets", { method: "POST", body: png, headers: { "content-type": "application/octet-stream" } })).json()) as AssetDto;
    const t = await thread("edit", noct.id);
    const res = await ctx.json<SendMessageResponse>(`/api/threads/${t.id}/edits`, post({ text: "hapus teks", modelId: noct.id, target: asset.id, params: { seed: 42, quality: "cepat" } }));
    expect((await collectRun(ctx, res.runId)).at(-1)).toMatchObject({ type: "done", status: "complete" });
    const [sent] = await bodies(res.assistantMessageId);
    expect(sent).toMatchObject({ width: 1024, height: 1024, seed: localEditSeed(42, png), sample_params: { sample_steps: 8, guidance: { txt_cfg: 1 } } });
    expect(sent!.seed).not.toBe(42);
    expect(localEditSeed(42, png)).toBe(localEditSeed(42, png));
    expect(localEditSeed(42, makePng(4, 1024))).not.toBe(localEditSeed(42, png));
  });

  it("queues a second thread, and restarts for another model", async () => {
    const { noct, other } = await setup();
    const a = await generate(noct.id, "satu");
    const b = await generate(other.id, "dua");
    const [ea, eb] = await Promise.all([collectRun(ctx, a.res.runId), collectRun(ctx, b.res.runId)]);
    expect(ea.at(-1)).toMatchObject({ status: "complete" });
    expect(eb.at(-1)).toMatchObject({ status: "complete" });
    expect((await ctx.json<LocalImageStatus>("/api/local-image")).running?.modelId).toBe("other-qwen");
  });

  it("cancels the job in the engine when the owner stops, then takes the next one", async () => {
    const { noct } = await setup();
    const { res } = await generate(noct.id, "lambat");
    for (let i = 0; i < 300 && !ctx.services.runs.snapshot(res.runId, 0)?.events.some((e: RunEvent) => e.type === "image_slot" && e.progress !== undefined); i++) await new Promise((r) => setTimeout(r, 10));
    await ctx.req(`/api/runs/${res.runId}/stop`, { method: "POST" });
    expect((await collectRun(ctx, res.runId)).at(-1)).toMatchObject({ type: "done", status: "stopped" });
    const next = await generate(noct.id, "kucing");
    expect((await collectRun(ctx, next.res.runId)).at(-1)).toMatchObject({ status: "complete" });
  });

  it("reports a job that fails, an engine that dies, and one that cannot start, and recovers", async () => {
    const { noct, models } = await setup();
    const run = async (modelId: string, text: string) => {
      const { t, res } = await generate(modelId, text);
      await collectRun(ctx, res.runId);
      return message(t.id, res.assistantMessageId);
    };
    expect((await run(noct.id, "gagal")).error).toContain("empty results");
    expect((await ctx.json<LocalImageStatus>("/api/local-image")).running).not.toBeNull();
    const full = (await run(noct.id, "penuh")).error;
    expect(full).toContain("Memori virtual Windows habis");
    expect(full).toContain("RAM graph capacity exceeded");
    // Switched off, so what it held is free again.
    expect((await ctx.json<LocalImageStatus>("/api/local-image")).running).toBeNull();
    expect((await run(noct.id, "mati")).error).toContain("out of memory");
    expect((await run(models.find((m) => m.modelId === "rusak")!.id, "x")).error).toContain("gagal menyala");
    expect((await run(noct.id, "kucing")).status).toBe("complete");
  });

  it("stops on request and forgets the setup without touching the files", async () => {
    const { noct } = await setup();
    await collectRun(ctx, (await generate(noct.id, "kucing")).res.runId);
    expect((await ctx.json<LocalImageStatus>("/api/local-image/stop", { method: "POST" })).running).toBeNull();
    const gone = await ctx.json<LocalImageStatus>("/api/local-image", { method: "DELETE" });
    expect(gone).toMatchObject({ config: null, endpointId: null });
  });
});
