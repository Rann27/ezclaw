import type { ImageParams, ImageReference, ImageRole, MessageDto, ModelDto, SendMessageResponse, ThreadDetailDto } from "@ezclaw/core";
import { ArrowDownIcon, ImageIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { Dialog } from "../components/Dialog";
import { ModelPickerDialog } from "../components/ModelPicker";
import { ratioFromParams } from "../components/image/ImageLoader";
import { moveDraft, useComposerDraft } from "../lib/composerDraft";
import { newImageParams, withSafeModePref } from "../lib/imageDefaults";
import { ProfileDialog } from "../components/ProfileDialog";
import { ThreadHeader } from "../components/ThreadHeader";
import { WorkspaceInspector } from "../components/WorkspaceInspector";
import { RequestLogDialog } from "../components/chat/RequestLogDialog";
import { ImageComposer } from "../components/image/ImageComposer";
import { ImageInspector } from "../components/image/ImageInspector";
import { AssistantTurn, UserTurn, type RunRequest } from "../components/image/ImageTurn";
import { useImageRun } from "../components/image/useImageRun";
import { canGenerate, keys, useEndpoints, useModelProfile, useModels, useSettings, useThread } from "../lib/queries";

const LAST_MODEL_KEY = "ezclaw.lastImageModel";

function stored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

interface Draft {
  modelId: string | null;
  params: ImageParams;
}

interface Typed {
  text: string;
  references: ImageReference[];
}
const draftKey = (threadId: string | undefined) => `image:${threadId ?? "new"}`;

function lastTyped(messages: MessageDto[] | undefined): Typed {
  const last = messages?.findLast((m) => m.role === "user");
  return {
    text: last?.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("") ?? "",
    references: last?.parts.flatMap((p) => (p.type === "image" ? [{ assetId: p.assetId, ...(p.role ? { role: p.role as ImageRole } : {}) }] : [])) ?? [],
  };
}

export function ImagePage() {
  const search = useSearch({ strict: false }) as { t?: string };
  const threadId = search.t;
  const navigate = useNavigate();
  const qc = useQueryClient();

  const thread = useThread(threadId);
  const models = useModels();
  const endpoints = useEndpoints();
  const settings = useSettings();
  const { live: liveRaw, attach, stop } = useImageRun(threadId, thread.data?.activeRun);
  const live = liveRaw && liveRaw.threadId === threadId ? liveRaw : null;

  const [draft, setDraft] = useState<Draft>(() => ({ modelId: null, params: newImageParams() }));
  const userEdited = useRef(false);
  const sent = useMemo(() => lastTyped(thread.data?.messages), [thread.data?.messages]);
  const [{ text, references }, setTyped] = useComposerDraft<Typed>(draftKey(threadId), sent);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [profileFor, setProfileFor] = useState<string | null>(null);
  const [logFor, setLogFor] = useState<string | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [sendError, setSendError] = useState<string | null>(null);
  const [focusSignal, setFocusSignal] = useState(0);
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [away, setAway] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  /* ----------------------------------------------------- draft initialisation */
  const loadedThread = thread.data?.id;
  useEffect(() => {
    userEdited.current = false;
    setSendError(null);
    if (thread.data) setDraft({ modelId: thread.data.modelId, params: withSafeModePref(thread.data.imageParams) });
    else if (!threadId) setDraft({ modelId: null, params: newImageParams() });
    // Re-run only when the thread being shown changes, not on every refetch of the same thread.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadedThread, threadId]);

  const modelList = models.data?.models;
  const imageModels = useMemo(() => (modelList ?? []).filter((m) => m.kind === "image" && canGenerate(m)), [modelList]);
  const chosen: ModelDto | null = useMemo(() => {
    const byId = (id: string | null | undefined) => imageModels.find((m) => m.id === id) ?? null;
    return byId(draft.modelId) ?? (userEdited.current ? null : (byId(settings.data?.defaultModels.image) ?? byId(stored(LAST_MODEL_KEY))));
  }, [imageModels, draft.modelId, settings.data?.defaultModels.image]);

  const profile = useModelProfile(chosen?.id ?? null);
  const spec = profile.data?.imageSpec ?? null;

  const update = useCallback((patch: Partial<Draft>) => {
    userEdited.current = true;
    setDraft((d) => ({ ...d, ...patch }));
  }, []);

  /* ------------------------------------------------------------------ sending */
  const running = !!live || !!thread.data?.activeRun;

  const run = useCallback(
    async (req: RunRequest) => {
      setSendError(null);
      const modelId = chosen?.id;
      if (!modelId) throw new Error("Pilih model gambar dulu.");
      try {
        let id = threadId;
        if (!id) {
          const created = await api<ThreadDetailDto>("/threads", { method: "POST", body: JSON.stringify({ mode: "image", modelId }) });
          id = created.id;
        }
        const res = await api<SendMessageResponse>(`/threads/${id}/images`, {
          method: "POST",
          body: JSON.stringify({ text: req.text, modelId, references: req.references, params: req.params, ...(req.exact ? { exact: true } : {}) }),
        });
        try {
          localStorage.setItem(LAST_MODEL_KEY, modelId);
        } catch {
          // Only a convenience.
        }
        const threadIdNow = id;
        await qc.fetchQuery({ queryKey: keys.thread(threadIdNow), queryFn: () => api<ThreadDetailDto>(`/threads/${threadIdNow}`), staleTime: 0 });
        void qc.invalidateQueries({ queryKey: ["threads"] });
        if (res.assistantMessageId) attach(res.runId, res.assistantMessageId, threadIdNow);
        if (!threadId) {
          moveDraft(draftKey(undefined), draftKey(threadIdNow));
          void navigate({ to: "/image", search: { t: threadIdNow } });
        }
        stick.current = true;
      } catch (err) {
        setSendError(err instanceof Error ? err.message : "Gagal mengirim.");
        throw err;
      }
    },
    [attach, chosen?.id, navigate, qc, threadId],
  );

  const sendFromComposer = useCallback(async () => {
    await run({ text, exact: false, references, params: draft.params });
  }, [draft.params, references, run, text]);

  const useAsReference = useCallback((assetId: string) => {
    setTyped(({ references: r }) => ({ references: r.some((x) => x.assetId === assetId) ? r : [...r, { assetId }] }));
    setFocusSignal((n) => n + 1);
  }, [setTyped]);

  /* ---------------------------------------------------------------- scrolling */
  const scrollToEnd = useCallback(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);
  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    stick.current = gap < 80;
    setAway(gap > 240);
  };
  useEffect(() => {
    if (stick.current) scrollToEnd();
  }, [live?.slots, live?.composed, thread.data?.messages.length, scrollToEnd]);

  /* ---------------------------------------------------------------- rendering */
  const endpoint = chosen ? endpoints.data?.endpoints.find((e) => e.id === chosen.endpointId) : undefined;
  const keyMissing = !!endpoint && endpoint.needsKey && !endpoint.hasKey;
  const messages = thread.data?.messages ?? [];
  const noEndpoints = endpoints.isSuccess && endpoints.data.endpoints.length === 0;
  const noImageModels = models.isSuccess && imageModels.length === 0;

  const inspector = (
    <ImageInspector
      model={chosen}
      onPickModel={() => setPickerOpen(true)}
      onShowProfile={() => chosen && setProfileFor(chosen.id)}
      params={draft.params}
      onParams={(p) => update({ params: p })}
      running={running}
    />
  );

  return (
    <div className="workbench flex h-full min-h-0">
      <section className="workbench-stage flex min-w-0 flex-1 flex-col" aria-label="Gambar">
        <ThreadHeader
          thread={thread.data}
          fallbackTitle="Gambar baru"
          renaming={renaming}
          setRenaming={setRenaming}
          onDelete={() => setDeleting(true)}
          showInspectorToggle
          inspectorOpen={inspectorOpen}
          onToggleInspector={() => setInspectorOpen((v) => !v)}
        />

        <div ref={scroller} onScroll={onScroll} className={`relative min-h-0 flex-1 overflow-y-auto ${!threadId && !messages.length ? "welcome-stage" : ""}`}>
          <div className="mx-auto grid w-full max-w-[var(--work-max)] gap-4 px-4 py-4">
            {threadId && thread.isPending && (
              <p className="flex items-center gap-2 text-ui text-fg-2" role="status">
                <span className="node node-run" aria-hidden />
                Memuat percakapan
              </p>
            )}
            {threadId && thread.isError && (
              <div className="grid gap-3 rounded-md bg-danger-soft p-4 text-ui text-danger-text" role="alert">
                <p>{thread.error.message}</p>
                <div className="flex flex-wrap gap-2">
                  <button type="button" className="btn btn-secondary" onClick={() => void thread.refetch()}>
                    Coba lagi
                  </button>
                  <Link to="/image" className="btn btn-ghost no-underline">
                    Mulai gambar baru
                  </Link>
                </div>
              </div>
            )}

            {!threadId && messages.length === 0 && <EmptyState noEndpoints={noEndpoints} noImageModels={noImageModels} hasModel={!!chosen} />}

            {messages.map((m) =>
              m.role === "user" ? (
                <UserTurn key={m.id} message={m} />
              ) : (
                <AssistantTurn
                  key={m.id}
                  message={m}
                  live={live && live.messageId === m.id ? live : null}
                  pendingRatio={ratioFromParams(draft.params)}
                  running={running}
                  maxReferences={spec?.maxInputImages ?? 0}
                  onShowRequest={setLogFor}
                  onRun={run}
                  onUseAsReference={useAsReference}
                />
              ),
            )}
          </div>

          {away && (
            <button
              type="button"
              className="btn btn-secondary sticky bottom-3 left-1/2 -translate-x-1/2 shadow-popover"
              onClick={() => {
                stick.current = true;
                scrollToEnd();
              }}
            >
              <ArrowDownIcon size={16} aria-hidden />
              Ke hasil terbaru
            </button>
          )}
        </div>

        <ImageComposer
          model={chosen}
          spec={spec}
          onPickModel={() => setPickerOpen(true)}
          running={running}
          keyMissing={keyMissing}
          text={text}
          onText={(t) => setTyped({ text: t })}
          references={references}
          onReferences={(r) => setTyped({ references: r })}
          params={draft.params}
          onParams={(p) => update({ params: p })}
          onSend={sendFromComposer}
          onStop={() => void stop()}
          error={sendError}
          focusSignal={focusSignal}
        />
      </section>

      {inspectorOpen && (
        <WorkspaceInspector label="Pengaturan gambar" mode="Image">
          {inspector}
        </WorkspaceInspector>
      )}

      <ModelPickerDialog
        open={pickerOpen}
        kind="image"
        accept={canGenerate}
        onClose={() => {
          setPickerOpen(false);
          setFocusSignal((n) => n + 1);
        }}
        selectedId={chosen?.id ?? null}
        onSelect={(m) => update({ modelId: m.id })}
      />
      <ProfileDialog modelId={profileFor} onClose={() => setProfileFor(null)} />
      <RequestLogDialog messageId={logFor} onClose={() => setLogFor(null)} />

      <Dialog
        open={deleting}
        onClose={() => setDeleting(false)}
        title="Hapus thread ini?"
        width="max-w-md"
        footer={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => setDeleting(false)}>
              Batal
            </button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={async () => {
                if (!threadId) return;
                try {
                  await api(`/threads/${threadId}`, { method: "DELETE" });
                  qc.removeQueries({ queryKey: keys.thread(threadId) });
                  void qc.invalidateQueries({ queryKey: ["threads"] });
                  setDeleting(false);
                  void navigate({ to: "/image", search: {} });
                } catch (err) {
                  setSendError(err instanceof Error ? err.message : "Gagal menghapus.");
                  setDeleting(false);
                }
              }}
            >
              Hapus thread
            </button>
          </>
        }
      >
        <p className="text-body text-fg-2">Percakapan dan permintaannya dihapus. Gambar hasilnya tetap tersimpan di folder data EZClaw.</p>
      </Dialog>
    </div>
  );
}

function EmptyState({ noEndpoints, noImageModels, hasModel }: { noEndpoints: boolean; noImageModels: boolean; hasModel: boolean }) {
  return (
    <div className="welcome">
      <span className="welcome-symbol"><ImageIcon size={30} weight="duotone" aria-hidden /></span>
      <h2>Bayangkan. Lalu buat gambarnya.</h2>
      {noEndpoints ? (
        <>
          <p className="welcome-description">Mulai dari deskripsi atau gambar referensi. Hubungkan provider yang mendukung pembuatan gambar untuk membuka studiomu.</p>
          <div className="welcome-actions"><Link to="/settings/endpoints" className="btn btn-primary">Hubungkan model gambar</Link></div>
        </>
      ) : noImageModels ? (
        <>
          <p className="welcome-description">Endpoint sudah terhubung. Tambahkan model dengan jenis Gambar atau ubah jenis model yang sudah ada di Settings.</p>
          <div className="welcome-actions"><Link to="/settings/models" className="btn btn-primary">Pilih model gambar</Link></div>
        </>
      ) : (
        <>
          <p className="welcome-description">{hasModel ? "Ceritakan gambar yang ada di kepalamu." : "Pilih model gambar, lalu ceritakan idemu."} Tambahkan referensi dan kembangkan hasilnya lewat percakapan.</p>
        </>
      )}
    </div>
  );
}
