import { memo, useRef, useState, type ComponentType } from "react";
import { ChevronRight, FolderOpen, FolderPlus, ListFilter, MoreHorizontal, PanelLeft, Plus, Search, Settings, SquarePen } from "lucide-react";
import { PopItem, PopTitle, Popover } from "@/components/Popover";
import { ProjectPicker } from "@/components/ProjectPicker";
import { AccountMenu } from "@/features/accounts/AccountMenu";
import type { ApiClient } from "@/lib/api";
import type { AccountId } from "@/lib/types";
import { hasTrafficLights } from "@/lib/host";
import { isNoProject } from "@/lib/noProject";
import type { Project, ThreadSummary } from "@/lib/types";
import { cn } from "@/lib/utils";
import { GROUPING_LABELS, holdsProject, useGroupedThreads, type Grouping } from "./grouping";
import { TaskItem } from "./TaskItem";

const GROUPINGS: readonly Grouping[] = ["project", "status", "updated"];

/** The small icon buttons: the top bar's toggle, the section header's two, the foot's gear. */
export const SIDEBAR_ICON_BUTTON =
  "touch-target grid size-xl flex-none place-items-center rounded-md text-fg-muted hover:bg-bg-hover hover:text-fg";

/**
 * One of the plain entries at the top. They are entries, not buttons with
 * frames: the sidebar's top is a list of places to go, and the task list below
 * is what the eye should land on.
 */
function TopEntry({
  icon: Icon,
  label,
  shortcut,
  onClick,
}: {
  icon: ComponentType<{ className?: string }>;
  label: string;
  shortcut: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={`${label} ${shortcut}`}
      className="group flex h-row w-full items-center gap-row-pad rounded-md px-row-pad text-body text-fg hover:bg-bg-hover"
    >
      <Icon className="size-lg flex-none text-fg-muted" />
      <span className="min-w-0 truncate">{label}</span>
      <span className="ml-auto text-fg-faint text-xs opacity-0 group-hover:opacity-100">{shortcut}</span>
    </button>
  );
}

/** A project's row: click starts a task in it; ⋯ or a right-click opens what else can be done with it. */
function ProjectRow({
  title,
  current,
  removable,
  className,
  onOpen,
  onRemove,
  children,
}: {
  title: string;
  current: boolean;
  /** Not offered rather than offered dead, as the task row does with 归档. */
  removable: boolean;
  className: string;
  onOpen: () => void;
  onRemove: () => void;
  children: React.ReactNode;
}) {
  const openMenu = useRef<(() => void) | null>(null);
  return (
    <div
      className="group/project relative"
      onContextMenu={(event) => {
        if (!removable) return;
        event.preventDefault();
        openMenu.current?.();
      }}
    >
      <button
        type="button"
        title={`在 ${title} 中新建任务`}
        aria-label={`在 ${title} 中新建任务`}
        onClick={onOpen}
        className={cn(className, "hover:bg-bg-hover", current && "bg-bg-active")}
      >
        {children}
        <Plus className="ml-auto size-md flex-none text-fg-faint" />
      </button>
      {removable && (
        <Popover
          align="end"
          openRef={openMenu}
          trigger={(props) => (
            <button
              type="button"
              aria-label="项目操作"
              {...props}
              className="touch-target absolute top-1/2 right-[calc(var(--spacing-row-pad)+var(--spacing-md)+var(--spacing-2xs))] grid size-xl -translate-y-1/2 place-items-center rounded-md text-fg-muted [@media(hover:none)]:opacity-100 opacity-0 hover:bg-bg-active hover:text-fg focus-visible:opacity-100 aria-expanded:opacity-100 group-hover/project:opacity-100"
            >
              <MoreHorizontal className="size-md" />
            </button>
          )}
        >
          {(close) => (
            <PopItem
              onClick={() => {
                close();
                onRemove();
              }}
            >
              从侧栏移除
            </PopItem>
          )}
        </Popover>
      )}
    </div>
  );
}

export interface SidebarProps {
  client: ApiClient;
  onManageAccount: (id: AccountId) => void;
  projects: Project[];
  /** The project of the current task or new-task draft. */
  projectId: string | null;
  threads: ThreadSummary[];
  grouping: Grouping;
  onGrouping: (grouping: Grouping) => void;
  selectedThreadId: string | null;
  connected: boolean;
  onSelect: (threadId: string) => void;
  onNewTask: () => void;
  /** 搜索 ⌘K: the command palette, which is also how tasks are searched. */
  onOpenPalette: () => void;
  onOpenSettings: () => void;
  /** 收起侧栏 ⌘B. */
  onToggle: () => void;
  onOpenProject: (projectId: string) => void;
  /** 从侧栏移除: the project and its tasks stop being listed; opening the folder again brings them back. */
  onRemoveProject: (projectId: string) => void;
  onOpenFolder: (repoPath: string) => Promise<void>;
  onPickFolder: () => Promise<string | null>;
  settingsOpen: boolean;
  /** `preserveChanges`: the row's menu confirmed the worktree's uncommitted changes go along. */
  onArchive: (threadId: string, archived: boolean, preserveChanges?: boolean) => void;
  /** How many files a task's worktree has not committed, asked before archiving or deleting it. */
  onCheckUncommitted: (threadId: string) => Promise<number>;
  /** 标为未读 / 标为已读 from the row's menu. */
  onUnread: (threadId: string, unread: boolean) => void;
  onDelete: (threadId: string) => void;
  onRename: (threadId: string, title: string) => void;
}

/**
 * Left column: the window strip, the top entries, the grouped task list, the foot.
 *
 * It is memoised, and so is every row: a snapshot that changes one task
 * re-renders that task's row, not the list around it. That holds only while what comes in is stable —
 * the snapshot keeps the identity of every task that did not change, and the
 * handlers are the workbench's own.
 */
export const Sidebar = memo(function Sidebar({
  client,
  onManageAccount,
  projects,
  projectId,
  threads,
  grouping,
  onGrouping,
  selectedThreadId,
  connected,
  onSelect,
  onNewTask,
  onOpenPalette,
  onOpenSettings,
  onToggle,
  onOpenProject,
  onRemoveProject,
  onOpenFolder,
  onPickFolder,
  settingsOpen,
  onArchive,
  onCheckUncommitted,
  onUnread,
  onDelete,
  onRename,
}: SidebarProps) {
  const groups = useGroupedThreads(threads, projects, grouping);
  // Only 已归档 folds, and only for as long as the sidebar is mounted: it is a
  // glance, not a preference.
  const [expanded, setExpanded] = useState(false);
  const GroupIcon = grouping === "project" ? FolderOpen : null;

  return (
    <aside className="flex min-h-0 min-w-0 flex-col overflow-hidden border-border border-r bg-bg-sidebar">
      {/* The window strip: the traffic lights sit on its left under the desktop
          shell, and the whole strip drags the window. */}
      <div
        data-tauri-drag-region="deep"
        className={cn("flex h-topbar flex-none items-center pr-sm", hasTrafficLights() ? "pl-traffic" : "pl-sm")}
      >
        <button type="button" title="收起侧栏 ⌘B" aria-label="收起侧栏" onClick={onToggle} className={SIDEBAR_ICON_BUTTON}>
          <PanelLeft className="size-lg" />
        </button>
      </div>

      <div className="flex flex-none flex-col gap-px px-sm pt-sm">
        <TopEntry icon={SquarePen} label="新任务" shortcut="⌘N" onClick={onNewTask} />
        <TopEntry icon={Search} label="搜索" shortcut="⌘K" onClick={onOpenPalette} />
      </div>

      {/* Group the list, or open a workspace and start a task in it. */}
      <div className="mt-section-gap flex h-row flex-none items-center pr-sm pl-[calc(var(--spacing-sm)+var(--spacing-row-pad))]">
        <span className="min-w-0 flex-1 truncate text-fg-muted text-xs">工作区</span>
        <Popover
          align="end"
          trigger={(props) => (
            <button
              type="button"
              {...props}
              aria-label="筛选"
              title={`分组方式：${GROUPING_LABELS[grouping]}`}
              className={SIDEBAR_ICON_BUTTON}
            >
              <ListFilter className="size-lg" />
            </button>
          )}
        >
          {(close) => (
            <>
              <PopTitle>分组方式</PopTitle>
              {GROUPINGS.map((entry) => (
                <PopItem
                  key={entry}
                  selected={entry === grouping}
                  onClick={() => {
                    onGrouping(entry);
                    close();
                  }}
                >
                  {GROUPING_LABELS[entry]}
                </PopItem>
              ))}
            </>
          )}
        </Popover>
        <ProjectPicker
          projects={projects}
          selectedId={projectId}
          onSelect={onOpenProject}
          onAdd={onOpenFolder}
          onPickFolder={onPickFolder}
          purpose="workspace"
          align="end"
          trigger={(props) => (
            <button type="button" {...props} aria-label="打开工作区" title="打开工作区" className={SIDEBAR_ICON_BUTTON}>
              <FolderPlus className="size-lg" />
            </button>
          )}
        />
      </div>

      <nav className="flex min-h-0 flex-1 flex-col gap-px overflow-y-auto px-sm pt-3xs pb-md">
        {groups.map((group) => {
          const folded = group.collapsible === true && !expanded;
          const title = (
            <>
              {group.collapsible === true ? (
                <ChevronRight
                  className={cn("size-lg flex-none text-fg-muted transition-transform duration-[var(--duration-fast)]", expanded && "rotate-90")}
                />
              ) : (
                GroupIcon != null && <GroupIcon className="size-lg flex-none text-fg-muted" />
              )}
              <span className="min-w-0 truncate">{group.title}</span>
              {group.count != null && <span className="text-fg-faint text-sm">{group.count}</span>}
            </>
          );
          const rowClass = "flex h-row w-full flex-none items-center gap-row-pad rounded-md px-row-pad text-left text-body text-fg";
          return (
            <div key={group.key} className="flex flex-col gap-px">
              {group.collapsible === true ? (
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => setExpanded((open) => !open)}
                  className={cn(rowClass, "hover:bg-bg-hover")}
                >
                  {title}
                </button>
              ) : group.projectId != null ? (
                <ProjectRow
                  title={group.title}
                  current={selectedThreadId == null && group.projectId === projectId}
                  removable={!isNoProject(group.projectId) && !threads.some((thread) => thread.projectId === group.projectId && holdsProject(thread))}
                  className={rowClass}
                  onOpen={() => onOpenProject(group.projectId!)}
                  onRemove={() => onRemoveProject(group.projectId!)}
                >
                  {title}
                </ProjectRow>
              ) : (
                <div className={rowClass}>{title}</div>
              )}
              {!folded &&
                group.threads.map((thread) => (
                  <TaskItem
                    key={thread.id}
                    thread={thread}
                    selected={thread.id === selectedThreadId}
                    onSelect={onSelect}
                    onArchive={onArchive}
                    onCheckUncommitted={onCheckUncommitted}
                    onUnread={onUnread}
                    onDelete={onDelete}
                    onRename={onRename}
                  />
                ))}
            </div>
          );
        })}
        {groups.length === 0 && <p className="px-row-pad py-sm text-fg-faint text-sm">还没有任务。</p>}
      </nav>

      <div className="flex h-foot flex-none items-center gap-sm pr-sm pl-[calc(var(--spacing-sm)+var(--spacing-row-pad))]">
        <AccountMenu client={client} connected={connected} onManage={onManageAccount} />
        <button
          type="button"
          title="设置 ⌘,"
          aria-label="设置"
          aria-pressed={settingsOpen}
          onClick={onOpenSettings}
          className={cn(SIDEBAR_ICON_BUTTON, settingsOpen && "bg-bg-active text-fg")}
        >
          <Settings className="size-lg" />
        </button>
      </div>
    </aside>
  );
});
