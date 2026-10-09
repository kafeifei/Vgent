import { useEffect, useRef, useState } from "react";
import { ChevronDown, GitBranch } from "lucide-react";
import type { Attachment } from "@/features/composer/attachments";
import { PopItem, PopTitle, Popover } from "@/components/Popover";
import { ProjectPicker } from "@/components/ProjectPicker";
import { Composer } from "@/features/composer/Composer";
import type { ApiClient, ModelPickPatch } from "@/lib/api";
import type { DraftTransport } from "@/lib/drafts";
import { NEW_TASK_DRAFT, useDraft } from "@/lib/drafts";
import { useToast } from "@/lib/toast";
import { NO_PROJECT_NAME, isNoProject } from "@/lib/noProject";
import type { EngineDescriptor, EngineId, Project, Settings, ThreadMode, WorkspaceMode } from "@/lib/types";

/**
 * The two run locations, with the sentence that tells them apart. 「独立检出」
 * is spelled out because the surprise it avoids — a worktree starts from the
 * *committed* HEAD, without your uncommitted work — is otherwise only
 * discovered afterwards (product.md: 选择器里要明说).
 */
export const WORKSPACES: ReadonlyArray<{ id: WorkspaceMode; label: string; hint: string }> = [
  { id: "project", label: "本机 · 主目录", hint: "直接改你手上的文件，收口时只能提交或按文件还原" },
  {
    id: "worktree",
    label: "本机 · worktree",
    hint: "独立检出，从已提交的 HEAD 开出，不带你未提交的改动；完成后可提交、开 PR 或带回主目录",
  },
];

/** 运行位置's menu: the title, and the two rows. A repo with no commits has no HEAD to cut from, so its worktree row is disabled. */
export function WorkspaceItems({
  workspace,
  onPick,
  canWorktree = true,
}: {
  workspace: WorkspaceMode;
  onPick: (workspace: WorkspaceMode) => void;
  canWorktree?: boolean;
}) {
  return (
    <>
      <PopTitle>运行位置</PopTitle>
      {WORKSPACES.map((entry) => (
        <PopItem
          key={entry.id}
          selected={entry.id === workspace}
          disabled={entry.id === "worktree" && !canWorktree}
          onClick={() => onPick(entry.id)}
        >
          <span className="flex flex-col gap-3xs whitespace-normal">
            <span className="text-fg">{entry.label}</span>
            <span className="text-fg-faint text-xs leading-snug">{entry.hint}</span>
          </span>
        </PopItem>
      ))}
    </>
  );
}

/**
 * 「配置 + 输入」, not 「欢迎语 + 建议」. One row above the composer — 项目, its
 * branch, 运行位置 — and 运行模式, 模型 and 思考等级 inside it; nothing under it.
 * 运行模式 is global: the chip writes the setting, not something of this task.
 */
export function EmptyState({
  projects,
  projectId,
  engines,
  settings,
  client,
  onSelectProject,
  onAddProject,
  onPickFolder,
  onStart,
  onRememberPick,
}: {
  projects: Project[];
  projectId: string | null;
  engines: EngineDescriptor[];
  settings: Settings | null;
  /**
   * The draft routes — this screen's draft lives on the server like every
   * other — plus the project's current branch, for the row above the composer.
   */
  client: DraftTransport & Pick<ApiClient, "getProjectBranch" | "putSettings">;
  onSelectProject: (projectId: string) => void;
  onAddProject: (repoPath: string) => Promise<void>;
  onPickFolder: () => Promise<string | null>;
  /** Resolves `false` when the task could not be created, which keeps the draft. */
  onStart: (
    text: string,
    engine: EngineId,
    workspace: WorkspaceMode,
    model: string | null,
    reasoningEffort: string | null,
    mode: ThreadMode,
    attachments: readonly Attachment[],
    serviceTier: string | null,
    contextWindow: number | null,
  ) => Promise<boolean>;
  onRememberPick: (modelKey: string, pick: ModelPickPatch) => void;
}) {
  const toast = useToast();
  // 草稿不丢, here too: the empty state has no task yet, so its draft is kept
  // under a fixed key until it becomes a task's first message.
  const draft = useDraft(NEW_TASK_DRAFT, client, toast);
  /**
   * The model this task will run on, and the engine that comes with it. Null
   * until the user picks one, so until then the settings answer — and keep
   * answering if they change while this screen is open.
   */
  const [picked, setPicked] = useState<{ engine: EngineId; model: string | null } | null>(null);
  // What the model runs with belongs to the model: the picker hands up the
  // ones it was last picked with, on arrival and on every switch.
  const [reasoningEffort, setReasoningEffort] = useState<string | null>(null);
  const [serviceTier, setServiceTier] = useState<string | null>(null);
  const [contextWindow, setContextWindow] = useState<number | null>(null);
  /** Null until the user picks one: until then the last started task's answers. */
  const [pickedWorkspace, setPickedWorkspace] = useState<WorkspaceMode | null>(null);
  /** 模式 rides on the creation request; there is no task to PATCH yet. */
  const [mode, setMode] = useState<ThreadMode>("agent");
  const project = projects.find((entry) => entry.id === projectId);
  const noProject = isNoProject(projectId);
  /** A repo with no commits yet cannot cut a worktree; the row is disabled and the choice falls back to 主目录. */
  const [canWorktree, setCanWorktree] = useState(true);
  const workspace = noProject || !canWorktree ? "project" : (pickedWorkspace ?? settings?.defaultWorkspace ?? "project");

  /**
   * The branch the row above the composer names: whichever one this checkout is
   * on, because that is both where a 主目录 task would write and what a worktree
   * task would be cut from. Fetched per project; a repo we cannot read simply
   * has no branch to show.
   */
  const [branch, setBranch] = useState<string | null>(null);
  useEffect(() => {
    setBranch(null);
    setCanWorktree(true);
    // 无项目 has no repository, so no branch either.
    if (projectId == null || isNoProject(projectId)) return;
    let cancelled = false;
    void client.getProjectBranch(projectId).then(
      (result) => {
        if (cancelled) return;
        setBranch(result.branch);
        setCanWorktree(result.hasCommits !== false);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [client, projectId]);

  const engine = picked?.engine ?? settings?.defaultEngine ?? engines[0]?.id;
  // `null` means「用默认」: the server falls back to `settings.defaultModel`.
  const model = picked?.model ?? (picked == null ? (settings?.defaultModel ?? null) : null);

  /** One in-flight start at a time: the text stays until the task really exists. */
  const starting = useRef(false);
  // 附件 are part of the draft too: a file dropped here is on the server under
  // `new` until it becomes the first message's, or the tile is removed.
  const { attachments, setAttachments } = draft;
  const submit = () => {
    if (engine == null || starting.current) return;
    const text = draft.value.trim();
    if (text === "" && attachments.length === 0) return;
    if (project == null && !noProject) {
      toast("先选一个项目");
      return;
    }
    starting.current = true;
    // A worktree is cut from a repository; 无项目 has none.
    void draft.submit(() => onStart(text, engine, noProject ? "project" : workspace, model, reasoningEffort, mode, attachments, serviceTier, contextWindow)).finally(() => {
      starting.current = false;
    });
  };

  // The engine list and the settings arrive in the same round trip; without
  // them there is no honest model to show.
  if (engine == null) return <div className="grid h-full place-items-center text-fg-faint text-sm">加载中…</div>;

  return (
    <div className="grid h-full min-h-0 grid-rows-[1fr_auto_auto_1fr] px-md">
      <div />
      <div className="mx-auto flex w-full max-w-log-max flex-wrap items-center gap-2xs text-fg-muted text-sm">
        <ProjectPicker
          projects={projects}
          selectedId={projectId}
          onSelect={onSelectProject}
          onAdd={onAddProject}
          onPickFolder={onPickFolder}
          trigger={(props) => (
            <button
              type="button"
              {...props}
              className="touch-target inline-flex h-xl min-w-0 max-w-full items-center gap-3xs rounded-sm px-xs hover:bg-bg-hover hover:text-fg"
            >
              <span className="truncate">{noProject ? NO_PROJECT_NAME : (project?.name ?? "选择仓库")}</span>
              <ChevronDown className="size-sm flex-none text-fg-faint" />
            </button>
          )}
        />
        {branch != null && (
          <span
            title={workspace === "worktree" ? "新任务从这个分支已提交的 HEAD 开出独立检出" : "新任务直接改这个检出里的文件"}
            className="inline-flex min-w-0 items-center gap-2xs px-xs"
          >
            <GitBranch className="size-md flex-none text-fg-faint" />
            <span className="min-w-0 truncate">{branch}</span>
          </span>
        )}
        {/* 运行位置：一个选择器，两个值，决定这个任务改谁的文件。只有这里能改，任务建出来就定了。 */}
        {noProject ? (
          <span title="这个任务不属于任何项目：它在自己的临时目录里跑，任务删掉目录也删掉" className="px-xs">
            临时目录
          </span>
        ) : (
          <Popover
            className="max-w-[calc(var(--spacing-3xl)*8)]"
            trigger={(props) => (
              <button
                type="button"
                {...props}
                title="这个任务在哪里改文件"
                className="inline-flex h-xl items-center gap-3xs rounded-sm px-xs hover:bg-bg-hover hover:text-fg"
              >
                <span>{WORKSPACES.find((entry) => entry.id === workspace)?.label}</span>
                <ChevronDown className="size-sm flex-none text-fg-faint" />
              </button>
            )}
          >
            {(close) => (
              <WorkspaceItems
                workspace={workspace}
                canWorktree={canWorktree}
                onPick={(picked) => {
                  setPickedWorkspace(picked);
                  close();
                  void client.putSettings({ defaultWorkspace: picked }).catch((error: Error) => toast(error.message));
                }}
              />
            )}
          </Popover>
        )}
      </div>

      <div className="mx-auto w-full max-w-log-max py-sm">
        <Composer
          value={draft.value}
          onChange={draft.edit}
          attachments={attachments}
          onAttachments={setAttachments}
          onSubmit={submit}
          live={false}
          engines={engines}
          engine={engine}
          model={model ?? undefined}
          runMode={settings?.runMode}
          onPickRunMode={(mode) => void client.putSettings({ runMode: mode }).catch((failure: Error) => toast(failure.message))}
          modelPicks={settings?.modelPicks}
          onRememberPick={onRememberPick}
          adoptRemembered
          onPickModel={(nextEngine, nextModel, options) => {
            setPicked({ engine: nextEngine, model: nextModel ?? null });
            // Settling「没选模型」onto a concrete one brings no options; the
            // picker adopts that model's remembered ones by itself.
            if (options == null) return;
            setReasoningEffort(options.reasoningEffort);
            setServiceTier(options.serviceTier);
            setContextWindow(options.contextWindow);
          }}
          contextWindow={contextWindow ?? undefined}
          onPickContext={setContextWindow}
          reasoningEffort={reasoningEffort ?? undefined}
          serviceTier={serviceTier ?? undefined}
          onPickServiceTier={setServiceTier}
          onPickReasoning={setReasoningEffort}
          mode={mode}
          onPickMode={setMode}
          autoFocus
          big
        />
      </div>

      <div />
    </div>
  );
}
