import { randomBytes, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { extname, isAbsolute, join, parse } from "node:path";
import type { LocalImageConfig, LocalImageDetected, LocalImageStatus, ProfilePatch } from "@ezclaw/core";
import { LOCAL_IMAGE_PRESET_ID } from "@ezclaw/registry";
import { and, eq } from "drizzle-orm";
import { cleanEnv, killTree } from "../agent/shell.js";
import type { Db } from "../db/client.js";
import { endpoints, models } from "../db/schema.js";
import { HttpError } from "../errors.js";
import { getSettings, updateSettings } from "../settings.js";
import type { RegistryService } from "./registry.js";

const START_TIMEOUT_MS = 90_000;
const MAX_LOG = 20_000;
const ENGINE_NAMES = ["sd-server.exe", "sd-server"];

const VAE_NAME = /(^|[_.-])vae([_.-]|$)/i;
const ENCODER_NAME = /qwen.?3.?vl|qwen2\.?5.?vl/i;
const VISION_NAME = /mmproj/i;
/** Files that sit in the same folder but are not models of their own. */
const IGNORED_NAME = /lora|lightning|_pe_|taesd|upscal/i;

export type SpawnEngine = (exe: string, args: string[], cwd: string) => ChildProcess;

const defaultSpawn: SpawnEngine = (exe, args, cwd) =>
  spawn(exe, args, { cwd, env: cleanEnv(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });

interface Running {
  modelId: string;
  child: ChildProcess;
  baseUrl: string;
  key: string;
  log: string;
  exited: boolean;
}

/** The engine while one job uses it. Release it when the job is over, whatever happened. */
export interface EngineLease {
  baseUrl: string;
  key: string;
  /** Why the engine died, or null while it runs. */
  failure: () => string | null;
  /** The errors the engine printed since the job began. */
  errors: () => string;
  /** Switches the engine off on release, so everything it held is given back. */
  discard: () => void;
  release: () => void;
}

/** The readable part of a crash: lines that name an error, or the last few. */
function tail(log: string): string {
  const lines = log.split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
  const errors = lines.filter((l) => /\[E\]|error|failed|out of memory/i.test(l));
  return (errors.length ? errors : lines).slice(-3).join(" | ").slice(0, 600);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => (a && typeof a === "object" ? resolve(a.port) : reject(new Error("Tidak ada port kosong."))));
    });
  });
}

/**
 * Runs stable-diffusion.cpp's server for the owner's own image models. It starts with the first job,
 * handles one job at a time (a second model means a restart), and stops after a quiet while so the
 * graphics card is free for other programs.
 */
export class LocalImageService {
  private running: Running | null = null;
  private idle: NodeJS.Timeout | null = null;
  private queue: Promise<void> = Promise.resolve();
  private busy = false;

  constructor(
    private readonly db: Db,
    private readonly registry: RegistryService,
    private readonly workDir: string,
    private readonly fetchImpl: typeof fetch,
    private readonly spawnEngine: SpawnEngine = defaultSpawn,
  ) {}

  /* ------------------------------------------------------------- settings */

  /** Looks for the engine and the model files; says in words what is missing. */
  detect(config: Pick<LocalImageConfig, "engineDir" | "modelDir">): LocalImageDetected {
    const problems: string[] = [];
    const list = (dir: string): { name: string; path: string; file: boolean }[] => {
      try {
        return readdirSync(dir, { withFileTypes: true }).map((e) => ({ name: e.name, path: join(dir, e.name), file: e.isFile() }));
      } catch {
        return [];
      }
    };
    for (const [label, dir] of [["mesin", config.engineDir], ["model", config.modelDir]] as const) {
      if (!isAbsolute(dir)) problems.push(`Folder ${label} harus berupa path lengkap.`);
    }
    if (problems.length) return { engine: null, models: [], textEncoder: null, vision: null, vae: null, problems };

    const engineFiles = [config.engineDir, join(config.engineDir, "bin")].flatMap(list);
    const engine = engineFiles.find((f) => f.file && ENGINE_NAMES.includes(f.name.toLowerCase()))?.path ?? null;
    if (!engine) problems.push("sd-server tidak ditemukan di folder mesin.");

    const top = list(config.modelDir);
    const files = [...top, ...top.filter((f) => !f.file).flatMap((f) => list(f.path))].filter((f) => f.file && [".safetensors", ".gguf"].includes(extname(f.name).toLowerCase()) && !IGNORED_NAME.test(f.name));
    const vae = files.find((f) => VAE_NAME.test(f.name))?.path ?? null;
    const vision = files.find((f) => VISION_NAME.test(f.name))?.path ?? null;
    const encoders = files.filter((f) => ENCODER_NAME.test(f.name) && !VISION_NAME.test(f.name));
    // A safetensors encoder carries its own vision part, which edits need.
    const textEncoder = (encoders.find((f) => f.name.toLowerCase().endsWith(".safetensors")) ?? encoders[0])?.path ?? null;
    const found = files
      .filter((f) => !VAE_NAME.test(f.name) && !VISION_NAME.test(f.name) && !ENCODER_NAME.test(f.name))
      .map((f) => ({ id: parse(f.name).name, file: f.path, bytes: statSync(f.path).size }));
    if (!found.length) problems.push("Tidak ada file model gambar (.safetensors atau .gguf) di folder model.");
    if (!textEncoder) problems.push("Text encoder Qwen3-VL tidak ditemukan di folder model.");
    if (!vae) problems.push("File VAE tidak ditemukan di folder model.");
    return { engine, models: found, textEncoder, vision: textEncoder?.toLowerCase().endsWith(".gguf") ? vision : null, vae, problems };
  }

  private endpointId(): string | null {
    return this.db.select({ id: endpoints.id }).from(endpoints).where(eq(endpoints.presetId, LOCAL_IMAGE_PRESET_ID)).get()?.id ?? null;
  }

  status(): LocalImageStatus {
    const config = getSettings(this.db).localImage;
    const alive = this.running && !this.running.exited ? this.running : null;
    return { config, detected: config ? this.detect(config) : null, endpointId: this.endpointId(), running: alive ? { modelId: alive.modelId, busy: this.busy } : null };
  }

  /** Saves the folders and keeps one endpoint with a model per file found. */
  save(config: LocalImageConfig): LocalImageStatus {
    const found = this.detect(config);
    if (found.problems.length) throw new HttpError(400, "local_image_incomplete", found.problems.join(" "));
    if (this.busy) throw new HttpError(409, "engine_busy", "Mesin sedang membuat gambar. Tunggu selesai atau tekan Stop dulu.");
    this.stop();
    updateSettings(this.db, { localImage: config });
    const endpointId =
      this.endpointId() ??
      this.registry.createEndpoint({ name: "Gambar lokal", presetId: LOCAL_IMAGE_PRESET_ID, protocol: "openai-chat", baseUrl: "http://127.0.0.1:7869", auth: { type: "none" } }).id;
    this.syncModels(endpointId, found);
    return this.status();
  }

  syncModels(endpointId: string, found: LocalImageDetected) {
    const patch: ProfilePatch = { inputModalities: ["text", "image"], outputModalities: ["image"], tools: false, image: { wire: "sdcpp-local" } };
    const now = new Date();
    const existing = this.db.select().from(models).where(eq(models.endpointId, endpointId)).all();
    for (const m of found.models) {
      const row = existing.find((e) => e.modelId === m.id);
      if (row) this.db.update(models).set({ kind: "image", discoveredPatch: patch, source: "discovered", discoveredAt: now }).where(eq(models.id, row.id)).run();
      else this.db.insert(models).values({ id: randomUUID(), endpointId, modelId: m.id, name: m.id, source: "discovered", kind: "image", discoveredPatch: patch, discoveredAt: now, createdAt: now }).run();
    }
    for (const row of existing) {
      if (found.models.some((m) => m.id === row.modelId)) continue;
      this.registry.detachThreads([row.id]);
      this.db.delete(models).where(and(eq(models.id, row.id), eq(models.endpointId, endpointId))).run();
    }
  }

  /** Forgets the folders and removes the endpoint. The model files are not touched. */
  remove(): LocalImageStatus {
    if (this.busy) throw new HttpError(409, "engine_busy", "Mesin sedang membuat gambar. Tunggu selesai atau tekan Stop dulu.");
    this.stop();
    updateSettings(this.db, { localImage: null });
    const id = this.endpointId();
    if (id) this.registry.deleteEndpoint(id);
    return this.status();
  }

  /** The endpoint's "Tes" button: checks the files without starting the engine. */
  test(endpointId: string): { ok: boolean; message: string } {
    const config = getSettings(this.db).localImage;
    if (!config) return { ok: false, message: "Folder belum diatur. Buka Settings, bagian Gambar lokal." };
    const found = this.detect(config);
    if (found.problems.length) return { ok: false, message: found.problems.join(" ") };
    this.syncModels(endpointId, found);
    return { ok: true, message: `File lengkap. ${found.models.length} model siap; mesin menyala saat dipakai.` };
  }

  /* --------------------------------------------------------------- engine */

  /** Waits for its turn, then hands over a running engine with `modelId` loaded. */
  async acquire(modelId: string, signal: AbortSignal): Promise<EngineLease> {
    let unlock!: () => void;
    const turn = this.queue;
    this.queue = new Promise<void>((r) => (unlock = r));
    try {
      await Promise.race([turn, new Promise<never>((_, reject) => (signal.aborted ? reject(signal.reason) : signal.addEventListener("abort", () => reject(signal.reason), { once: true })))]);
    } catch (err) {
      // This place in the queue is given up, but the ones behind still wait for the job in front.
      void turn.then(unlock);
      throw err;
    }
    this.busy = true;
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    let discard = false;
    const release = () => {
      this.busy = false;
      if (discard) this.stop();
      const minutes = getSettings(this.db).localImage?.idleMinutes ?? 5;
      if (this.idle) clearTimeout(this.idle);
      this.idle = setTimeout(() => !this.busy && this.stop(), minutes * 60_000);
      this.idle.unref();
      unlock();
    };
    try {
      const run = await this.ensure(modelId, signal);
      // Only what this job prints matters from here on.
      run.log = "";
      return {
        errors: () => (/\[E\]/.test(run.log) ? tail(run.log) : ""),
        discard: () => (discard = true),
        baseUrl: run.baseUrl,
        key: run.key,
        failure: () => (run.exited ? tail(run.log) || "Mesin berhenti tanpa pesan." : null), release };
    } catch (err) {
      release();
      throw err;
    }
  }

  private async ensure(modelId: string, signal: AbortSignal): Promise<Running> {
    if (this.running && !this.running.exited && this.running.modelId === modelId) return this.running;
    this.stop();
    const config = getSettings(this.db).localImage;
    if (!config) throw new Error("Model lokal belum diatur. Buka Settings, bagian Gambar lokal.");
    const found = this.detect(config);
    const model = found.models.find((m) => m.id === modelId);
    if (found.problems.length) throw new Error(found.problems.join(" "));
    if (!model) throw new Error(`File model ${modelId} tidak ada lagi di folder model.`);

    const port = await freePort();
    const key = randomBytes(18).toString("base64url");
    mkdirSync(this.workDir, { recursive: true });
    const args = [
      "--diffusion-model", model.file,
      "--llm", found.textEncoder!,
      ...(found.vision ? ["--llm_vision", found.vision] : []),
      "--vae", found.vae!,
      "--offload-to-cpu",
      "--listen-ip", "127.0.0.1",
      "--listen-port", String(port),
      "--api-key", key,
      "--no-media-view",
    ];
    const run: Running = { modelId, child: this.spawnEngine(found.engine!, args, this.workDir), baseUrl: `http://127.0.0.1:${port}`, key, log: "", exited: false };
    this.running = run;
    const keep = (d: Buffer) => (run.log = (run.log + d.toString("utf8")).slice(-MAX_LOG));
    run.child.stdout?.on("data", keep);
    run.child.stderr?.on("data", keep);
    run.child.on("error", (e) => {
      run.log += `\nerror: ${e.message}`;
      run.exited = true;
    });
    run.child.on("close", () => (run.exited = true));

    const until = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < until) {
      if (signal.aborted) {
        // Half started: the next job begins with a fresh engine.
        this.stop();
        throw signal.reason;
      }
      if (run.exited) throw new Error(`Mesin gambar gagal menyala: ${tail(run.log) || "tidak ada pesan."}`);
      try {
        const res = await this.fetchImpl(`${run.baseUrl}/sdcpp/v1/capabilities`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(2000) });
        if (res.ok) return run;
      } catch {
        // Not listening yet.
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    this.stop();
    throw new Error(`Mesin gambar tidak siap setelah ${START_TIMEOUT_MS / 1000} detik.`);
  }

  stop() {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    const run = this.running;
    this.running = null;
    if (run && !run.exited) killTree(run.child.pid);
  }
}
