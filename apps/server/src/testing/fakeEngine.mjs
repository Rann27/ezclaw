// Stands in for stable-diffusion.cpp's sd-server: same flags, same job API, instant pictures.
// A prompt with "lambat" keeps working until cancelled, "mati" kills the process, "gagal" fails the job.
import { createServer } from "node:http";

const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const key = arg("--api-key");
if (arg("--diffusion-model").includes("rusak")) {
  console.error("[E] failed to load model: bad magic");
  process.exit(1);
}
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const jobs = new Map();
const seen = [];

createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  const json = (s, v) => {
    res.writeHead(s, { "content-type": "application/json" });
    res.end(JSON.stringify(v));
  };
  if (req.headers.authorization !== `Bearer ${key}`) return json(401, { error: "key" });
  if (req.url === "/sdcpp/v1/capabilities") return json(200, { current_mode: "img_gen" });
  if (req.url === "/test/seen") return json(200, seen);
  if (req.url === "/sdcpp/v1/img_gen") {
    const body = JSON.parse(raw);
    const active = [...jobs.values()].filter((j) => j.status === "generating").length;
    seen.push({ ...body, ref_images: body.ref_images.length, activeBefore: active, model: arg("--diffusion-model") });
    const id = `job_${jobs.size + 1}`;
    jobs.set(id, { id, status: "generating", prompt: body.prompt, polls: 0 });
    return json(202, { id, status: "queued" });
  }
  const m = /^\/sdcpp\/v1\/jobs\/([^/]+)(\/cancel)?$/.exec(req.url);
  const job = m && jobs.get(m[1]);
  if (!job) return json(404, {});
  if (m[2]) {
    job.status = "cancelled";
    seen.push({ cancelled: job.id });
    return json(200, job);
  }
  job.polls++;
  if (job.prompt.includes("mati")) {
    console.error("[E] CUDA out of memory");
    process.exit(3);
  }
  if (job.prompt.includes("penuh")) {
    console.error("[E] RAM graph capacity exceeded. Requested 0 bytes");
    return setTimeout(() => json(200, { ...job, status: "failed", error: { message: "line 51, column 21: prompt encoding failed" } }), 60);
  }
  if (job.prompt.includes("gagal")) return json(200, { ...job, status: "failed", error: { message: "generate_image returned empty results" } });
  if (job.status === "generating" && !job.prompt.includes("lambat") && job.polls > 2) job.status = "completed";
  json(200, { ...job, progress: { stage: "sampling", completed: job.polls, total: 4 }, result: job.status === "completed" ? { images: [{ b64_json: PNG }] } : null });
}).listen(Number(arg("--listen-port")), "127.0.0.1");
