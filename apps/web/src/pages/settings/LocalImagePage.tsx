import type { LocalImageConfig, LocalImageDetected, LocalImageStatus } from "@ezclaw/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { api } from "../../api";
import { FolderPicker } from "../../components/agent/FolderPicker";
import { useInvalidateRegistry } from "../../lib/queries";

const KEY = ["local-image"] as const;
const fileName = (p: string) => p.split(/[\\/]/).pop() ?? p;

/** Settings for the image model EZClaw runs itself: two folders, what was found in them, and the engine's state. */
export function LocalImagePage() {
  const qc = useQueryClient();
  const invalidateRegistry = useInvalidateRegistry();
  const id = useId();
  const status = useQuery({ queryKey: KEY, queryFn: () => api<LocalImageStatus>("/local-image"), refetchInterval: (q) => (q.state.data?.running ? 4000 : false) });
  const [form, setForm] = useState<LocalImageConfig>({ engineDir: "", modelDir: "", idleMinutes: 5 });
  const [picking, setPicking] = useState<"engineDir" | "modelDir" | null>(null);
  const [checked, setChecked] = useState<LocalImageDetected | null>(null);

  const saved = status.data?.config;
  useEffect(() => {
    if (saved) setForm(saved);
  }, [saved]);

  const apply = (s: LocalImageStatus) => {
    qc.setQueryData(KEY, s);
    setChecked(null);
    invalidateRegistry();
  };
  const body = JSON.stringify(form);
  const detect = useMutation({ mutationFn: () => api<LocalImageDetected>("/local-image/detect", { method: "POST", body }), onSuccess: setChecked });
  const save = useMutation({ mutationFn: () => api<LocalImageStatus>("/local-image", { method: "PUT", body }), onSuccess: apply });
  const remove = useMutation({ mutationFn: () => api<LocalImageStatus>("/local-image", { method: "DELETE" }), onSuccess: apply });
  const stop = useMutation({ mutationFn: () => api<LocalImageStatus>("/local-image/stop", { method: "POST" }), onSuccess: apply });
  const busy = detect.isPending || save.isPending || remove.isPending || stop.isPending;
  const error = detect.error ?? save.error ?? remove.error ?? stop.error;
  const found = checked ?? status.data?.detected ?? null;
  const running = status.data?.running ?? null;
  const ready = form.engineDir.trim() !== "" && form.modelDir.trim() !== "";

  const folder = (key: "engineDir" | "modelDir", label: string, hint: string) => (
    <div className="grid gap-1">
      <label htmlFor={`${id}-${key}`} className="text-dense font-semibold">
        {label}
      </label>
      <div className="flex gap-2">
        <input id={`${id}-${key}`} className="input min-w-0 flex-1 font-code text-dense" value={form[key]} spellCheck={false} aria-describedby={`${id}-${key}-hint`} onChange={(e) => setForm({ ...form, [key]: e.target.value })} />
        <button type="button" className="btn btn-secondary" onClick={() => setPicking(key)}>
          Pilih folder
        </button>
      </div>
      <p id={`${id}-${key}-hint`} className="text-dense text-fg-3">
        {hint}
      </p>
    </div>
  );

  return (
    <div className="grid max-w-3xl gap-6">
      <p className="max-w-prose text-body text-fg-2">
        Jalankan Qwen Image 2.1 di kartu grafismu sendiri lewat stable-diffusion.cpp. EZClaw menyalakan mesinnya saat dipakai dan mematikannya setelah menganggur. Modelnya muncul di mode Image dan Edit.
      </p>

      {status.isPending && (
        <p className="flex items-center gap-2 text-ui text-fg-2" role="status">
          <span className="node node-run" aria-hidden />
          Memuat pengaturan
        </p>
      )}
      {status.isError && (
        <p className="rounded-sm bg-danger-soft px-3 py-2 text-dense text-danger-text" role="alert">
          {status.error.message}
        </p>
      )}

      {status.isSuccess && (
        <>
          <form
            className="grid gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate();
            }}
          >
            {folder("engineDir", "Folder mesin", "Folder hasil ekstrak stable-diffusion.cpp yang berisi sd-server.")}
            {folder("modelDir", "Folder model", "Berisi model gambar, text encoder Qwen3-VL, dan VAE. Setiap model gambar di folder ini jadi satu pilihan.")}
            <div className="grid gap-1">
              <label htmlFor={`${id}-idle`} className="text-dense font-semibold">
                Matikan setelah menganggur (menit)
              </label>
              <input id={`${id}-idle`} type="number" min={1} max={240} className="input w-28" value={form.idleMinutes} onChange={(e) => setForm({ ...form, idleMinutes: Math.min(240, Math.max(1, Math.trunc(Number(e.target.value)) || 1)) })} />
            </div>
            {error && (
              <p className="rounded-sm bg-danger-soft px-3 py-2 text-dense text-danger-text" role="alert">
                {error.message}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <button type="submit" className="btn btn-primary" disabled={!ready || busy}>
                Simpan
              </button>
              <button type="button" className="btn btn-secondary" disabled={!ready || busy} onClick={() => detect.mutate()}>
                Periksa file
              </button>
              {saved && (
                <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => remove.mutate()} title="Menghapus pengaturan dan endpoint Gambar lokal. File model tidak disentuh.">
                  Lepas dari EZClaw
                </button>
              )}
            </div>
          </form>

          {found && (
            <section aria-labelledby={`${id}-found`} className="grid gap-2">
              <h2 id={`${id}-found`} className="text-title font-semibold">
                File yang ditemukan
              </h2>
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-dense">
                <dt className="text-fg-3">Mesin</dt>
                <dd className="break-all font-code">{found.engine ?? "tidak ada"}</dd>
                <dt className="text-fg-3">Model gambar</dt>
                <dd className="break-all font-code">{found.models.length ? found.models.map((m) => `${m.id} (${(m.bytes / 1024 ** 3).toFixed(1)} GB)`).join(", ") : "tidak ada"}</dd>
                <dt className="text-fg-3">Text encoder</dt>
                <dd className="break-all font-code">{found.textEncoder ? fileName(found.textEncoder) : "tidak ada"}</dd>
                <dt className="text-fg-3">VAE</dt>
                <dd className="break-all font-code">{found.vae ? fileName(found.vae) : "tidak ada"}</dd>
              </dl>
              {found.problems.length > 0 && (
                <ul className="grid gap-1 rounded-sm bg-danger-soft px-3 py-2 text-dense text-danger-text" role="alert">
                  {found.problems.map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {saved && (
            <section aria-labelledby={`${id}-engine`} className="grid justify-items-start gap-2">
              <h2 id={`${id}-engine`} className="text-title font-semibold">
                Mesin
              </h2>
              <p className="text-dense text-fg-2" role="status">
                {running ? `${running.busy ? "Sedang membuat gambar" : "Menyala dan menganggur"} dengan ${running.modelId}.` : "Mati. Menyala sendiri saat kamu membuat atau mengedit gambar."}
              </p>
              {running && (
                <button type="button" className="btn btn-secondary" disabled={busy || running.busy} onClick={() => stop.mutate()}>
                  Matikan sekarang
                </button>
              )}
              <p className="max-w-prose text-dense text-fg-3">Kartu 12 GB hampir penuh saat mengedit, jadi tutup ComfyUI dan game dulu. Bobot Qwen Image 2.1 berlisensi riset, hanya untuk pemakaian nonkomersial.</p>
            </section>
          )}
        </>
      )}

      <FolderPicker
        open={picking !== null}
        onClose={() => setPicking(null)}
        initial={picking ? form[picking] || null : null}
        recent={[]}
        title={picking === "engineDir" ? "Pilih folder mesin" : "Pilih folder model"}
        onPick={(path) => {
          if (picking) setForm((f) => ({ ...f, [picking]: path }));
          setPicking(null);
        }}
      />
    </div>
  );
}
