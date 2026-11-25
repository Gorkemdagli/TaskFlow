import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  DndContext,
  DragOverlay,
  closestCenter,
  KeyboardSensor,
  MouseSensor,
  pointerWithin,
  TouchSensor,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
  type CollisionDetection,
} from '@dnd-kit/core';
import { useTeams, useTeam } from '@/hooks/queries/useTeams';
import {
  useTasks,
  useTask,
  useTaskComments,
  useUpdateTaskStatus,
  useProposeTaskStatus,
  useAckTaskStatus,
  type Task,
  type TaskStatus,
} from '@/hooks/tasks';
import { useAuthStore, type AuthUser } from '@/stores/authStore';
import { useTeamStore } from '@/stores/teamStore';
import { canCommentOnTask, canUpdateTaskStatus, isCompanyAdmin } from '@/lib/permissions';
import { getDisplayStatus } from '@/lib/taskDisplay';
import { formatCalendarDateDisplay } from '@/lib/calendarDate';
import { TaskCard } from '@/components/tasks/TaskCard';
import { CommentInput } from '@/components/comments/CommentInput';
import { CommentList } from '@/components/comments/CommentList';
import { AssigneeAvatarStack } from '@/components/tasks/AssigneeAvatarStack';
import { PendingStatusBadge } from '@/components/tasks/PendingStatusBadge';
import { CreateTaskDialog } from '@/components/tasks/CreateTaskDialog';
import { ProposeConfirmDialog } from '@/components/tasks/ProposeConfirmDialog';
import { Skeleton } from '@/components/ui/skeleton';
import { MAX_RENDERED_RECORDS, RECORD_CAP_MESSAGE } from '@/lib/listLimits';
import { CalendarDays, ChevronLeft, ChevronRight, X } from 'lucide-react';
import { useTranslation } from '@/i18n';
import { useRouteDataReadiness } from '@/components/layout/RouteDataReadiness';

const COLUMNS: { status: TaskStatus; label: string; color: string; dropRing: string }[] = [
  { status: 'todo', label: 'Yapılacak', color: 'border-status-todo', dropRing: 'ring-status-todo' },
  {
    status: 'in_progress',
    label: 'Yapılıyor',
    color: 'border-status-inprogress',
    dropRing: 'ring-status-inprogress',
  },
  { status: 'done', label: 'Yapıldı', color: 'border-status-done', dropRing: 'ring-status-done' },
];

const EMPTY_TASKS: Task[] = [];
const TASKS_PER_COLUMN = 10;

const dashboardCollisionDetection: CollisionDetection = (args) =>
  args.pointerCoordinates ? pointerWithin(args) : closestCenter(args);

type WorkflowFilter = 'overdue' | 'today' | 'pending' | 'upcoming' | 'archived';

const WORKFLOW_ITEMS: Array<{
  id: WorkflowFilter;
  label: string;
  dotClass: string;
}> = [
  { id: 'overdue', label: 'Geciken', dotClass: 'bg-priority-high' },
  { id: 'today', label: 'Bugün', dotClass: 'bg-primary' },
  { id: 'pending', label: 'Onay Bekliyor', dotClass: 'bg-status-todo' },
  { id: 'upcoming', label: 'Yaklaşan', dotClass: 'bg-status-todo' },
  { id: 'archived', label: 'Arşiv', dotClass: 'bg-secondary-foreground' },
];

const STATUS_LABEL: Record<TaskStatus, string> = {
  todo: 'Yapılacak',
  in_progress: 'Yapılıyor',
  done: 'Yapıldı',
};

const PRIORITY_LABEL: Record<Task['priority'], string> = {
  high: 'Yüksek',
  medium: 'Orta',
  low: 'Düşük',
};

const STATUS_BADGE_CLASS: Record<TaskStatus, string> = {
  todo: 'border-status-todo/40 bg-status-todo/10 text-status-todo',
  in_progress: 'border-status-inprogress/40 bg-status-inprogress/10 text-status-inprogress',
  done: 'border-status-done/40 bg-status-done/10 text-status-done',
};

const PRIORITY_BADGE_CLASS: Record<Task['priority'], string> = {
  high: 'border-priority-high/40 bg-priority-high/10 text-priority-high',
  medium: 'border-priority-medium/40 bg-priority-medium/10 text-priority-medium',
  low: 'border-priority-low/40 bg-priority-low/10 text-priority-low',
};

function compareDashboardTasks(a: Task, b: Task) {
  if (a.deadline !== b.deadline) {
    if (a.deadline === null) return 1;
    if (b.deadline === null) return -1;
    return a.deadline.localeCompare(b.deadline);
  }
  return b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);
}

function WorkflowStrip({
  counts,
  activeFilter,
  onSelect,
}: {
  counts: { pending: number; upcoming: number; today: number; overdue: number; archived: number };
  activeFilter: WorkflowFilter | null;
  onSelect: (filter: WorkflowFilter) => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="workflow-strip"
      className="mb-6 grid rounded-md border border-border bg-muted/40 md:flex md:overflow-hidden lg:shrink-0"
    >
      <div className="flex min-w-0 flex-col justify-center border-b border-border px-4 py-3 md:min-w-[8rem] md:border-b-0 md:border-r">
        <span className="text-sm font-semibold text-foreground">{t('İş Akışı')}</span>
      </div>
      {WORKFLOW_ITEMS.map((item) => {
        const active = activeFilter === item.id;

        return (
          <button
            key={item.id}
            type="button"
            aria-pressed={active}
            data-testid={`workflow-filter-${item.id}`}
            onClick={() => onSelect(item.id)}
            className={`flex w-full flex-1 items-center justify-between gap-3 border-b border-border px-4 py-3 text-left transition-colors last:border-b-0 hover:bg-secondary md:min-w-[10rem] md:border-b-0 md:border-r md:last:border-r-0 ${
              active ? 'bg-primary/10 text-primary' : 'text-foreground'
            }`}
          >
            <span className="flex min-w-0 items-center gap-2">
              <span aria-hidden className={`h-2.5 w-2.5 shrink-0 rounded-full ${item.dotClass}`} />
              <span className="truncate text-sm font-medium">{t(item.label)}</span>
            </span>
            <span
              data-testid={`workflow-count-${item.id}`}
              className="text-xs text-muted-foreground tabular-nums"
            >
              {counts[item.id]}
            </span>
          </button>
        );
      })}
    </div>
  );
}

function StatusColumn({
  column,
  tasks,
  isLoading,
  userId,
  teamId,
  showTeam,
  selectedTaskId,
  onSelectTask,
  draggable = true,
}: {
  column: (typeof COLUMNS)[number];
  tasks: Task[];
  isLoading: boolean;
  userId?: string;
  teamId?: string | null;
  showTeam?: boolean;
  selectedTaskId?: string | null;
  onSelectTask?: (taskId: string) => void;
  draggable?: boolean;
}) {
  const { t } = useTranslation();
  const { setNodeRef, isOver } = useDroppable({ id: column.status });
  const taskListRef = useRef<HTMLDivElement>(null);

  const scrollTasks = (direction: -1 | 1) => {
    const taskList = taskListRef.current;
    if (!taskList) return;
    taskList.scrollBy({ left: direction * taskList.clientWidth, behavior: 'smooth' });
  };

  return (
    <div
      ref={setNodeRef}
      id={column.status}
      data-testid={`column-${column.status}`}
      data-status={column.status}
      className={`min-w-0 rounded-md border-t-4 bg-card/30 p-4 ${column.color} lg:flex lg:h-full lg:min-h-0 lg:flex-col ${
        isOver ? `ring-2 ring-inset ${column.dropRing}` : ''
      }`}
    >
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-sm font-medium text-foreground">{t(column.label)}</h2>
        <span className="text-xs text-muted-foreground">{tasks.length}</span>
      </div>
      <div
        className={tasks.length === 0 && !isLoading
          ? 'min-h-0 lg:flex lg:min-h-0 lg:flex-1 lg:flex-col'
          : 'min-h-[200px] lg:flex lg:min-h-0 lg:flex-1 lg:flex-col'}
      >
        {isLoading ? (
          <div className="space-y-3" aria-label={t('Görevler yükleniyor')}>
            <Skeleton className="h-24 w-full rounded-md" />
            <Skeleton className="h-24 w-full rounded-md" />
          </div>
        ) : tasks.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('Bu sütunda henüz görev yok')}</p>
        ) : (
          <div className="lg:flex lg:min-h-0 lg:flex-1 lg:flex-col">
            <div
              ref={taskListRef}
              id={`task-carousel-${column.status}`}
              data-testid={`task-carousel-${column.status}`}
              className="flex snap-x snap-mandatory gap-3 overflow-x-auto pb-1 md:block md:space-y-3 md:overflow-visible md:pb-0 lg:min-h-0 lg:flex-1 lg:overflow-x-hidden lg:overflow-y-auto lg:overscroll-contain"
            >
              {tasks.map((task) => (
                <div key={task.id} className="min-w-full snap-start md:min-w-0">
                  <TaskCard
                    task={task}
                    draggable={draggable}
                    currentUserId={userId}
                    showTeam={showTeam}
                    mobileSplitNavigation
                    selected={selectedTaskId === task.id}
                    onSelect={onSelectTask ? () => onSelectTask(task.id) : undefined}
                  />
                </div>
              ))}
            </div>
            {tasks.length > 1 && (
              <div className="mt-3 flex items-center justify-between md:hidden">
                <button
                  type="button"
                  aria-label={t('{{label}} önceki görev', { label: t(column.label) })}
                  onClick={() => scrollTasks(-1)}
                  className="inline-flex h-11 w-11 items-center justify-center rounded-md border border-border bg-card/90 text-secondary-foreground shadow-card transition-colors hover:bg-secondary"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  aria-label={t('{{label}} sonraki görev', { label: t(column.label) })}
                  onClick={() => scrollTasks(1)}
                  className="inline-flex h-11 w-11 items-center justify-center rounded-md border border-border bg-card/90 text-secondary-foreground shadow-card transition-colors hover:bg-secondary"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>
            )}
          </div>
        )}
      </div>
      {!isLoading && tasks.length > 0 && (
        <Link
          to={`/tasks?status=${column.status}&displayStatus=${column.status}${teamId ? `&teamId=${encodeURIComponent(teamId)}` : ''}`}
          className="mt-3 inline-flex min-h-9 items-center text-xs font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
          {t('Daha fazlasını gör')}
        </Link>
      )}
    </div>
  );
}

function MemberTaskDetailPanel({
  task,
  comments,
  commentsLoading,
  onClose,
  user,
}: {
  task: Task;
  comments: NonNullable<ReturnType<typeof useTaskComments>['data']>['comments'];
  commentsLoading: boolean;
  onClose: () => void;
  user: AuthUser | null;
}) {
  const { t, i18n } = useTranslation();
  const ackStatus = useAckTaskStatus();
  const hasPending = task.pendingStatus !== null;
  const youAreAssignee = task.assignees.some((assignee) => assignee.userId === user?.id);
  const yourAcked = task.statusAcks.some(
    (ack) => ack.userId === user?.id && ack.pendingVersion === task.pendingVersion,
  );
  const isProposer = task.pendingProposedBy === user?.id;
  const canAck = hasPending && youAreAssignee && !yourAcked && !isProposer;
  const blockedReason = task.blockedReason?.trim() || null;

  return (
    <>
      <aside
        data-testid="member-task-detail-panel"
        role="dialog"
        aria-label={t('Görev ayrıntısı')}
        className="hidden overflow-hidden border-l border-border bg-card text-card-foreground shadow-modal lg:fixed lg:bottom-0 lg:right-0 lg:top-14 lg:flex lg:w-[min(38vw,32rem)] lg:flex-col lg:shadow-none"
      >
        <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-3">
            <span className="text-sm font-semibold">{t('Görev ayrıntısı')}</span>
            <Link
              to={`/tasks/${task.id}`}
              className="inline-flex h-8 items-center rounded-md border border-border px-3 text-xs font-medium text-secondary-foreground transition-colors hover:bg-secondary hover:text-foreground"
            >
              {t('Göreve git')}
            </Link>
          </div>
          <button
            type="button"
            autoFocus
            onClick={onClose}
            aria-label={t('Görev ayrıntısını kapat')}
            className="inline-flex h-9 w-9 items-center justify-center rounded-md text-secondary-foreground hover:bg-secondary"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col p-5">
          <div className="shrink-0 space-y-6">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`rounded-sm border px-2 py-1 text-xs font-medium ${STATUS_BADGE_CLASS[task.status]}`}
              >
                {t(STATUS_LABEL[task.status])}
              </span>
              <span
                className={`rounded-sm border px-2 py-1 text-xs font-medium ${PRIORITY_BADGE_CLASS[task.priority]}`}
              >
                {t(PRIORITY_LABEL[task.priority])}
              </span>
              {task.isBlocked && (
                <span
                  data-testid="member-task-blocked-badge"
                  title={blockedReason ?? undefined}
                  aria-label={blockedReason ? t('Engellendi: {{reason}}', { reason: blockedReason }) : t('Engellendi')}
                  tabIndex={blockedReason ? 0 : undefined}
                  className="rounded-sm border border-priority-high/40 bg-priority-high/10 px-2 py-1 text-xs font-medium text-priority-high focus:outline-none focus:ring-2 focus:ring-primary"
                >
                  Engellendi
                </span>
              )}
              {task.pendingStatus && task.pendingProposer?.id !== user?.id && (
                <PendingStatusBadge status={task.pendingStatus} />
              )}
              {canAck && (
                <button
                  type="button"
                  onClick={() =>
                    ackStatus.mutate({ taskId: task.id, pendingVersion: task.pendingVersion })
                  }
                  disabled={ackStatus.isPending}
                  className="h-8 rounded-md bg-primary px-3 text-xs font-medium text-black transition-colors hover:bg-primary-hover disabled:opacity-50"
                >
                  {ackStatus.isPending ? t('Onaylanıyor...') : t('Onayla')}
                </button>
              )}
            </div>

            <h2 className="text-xl font-semibold leading-tight">
              <Link to={`/tasks/${task.id}`} className="transition-colors hover:text-primary">
                {task.title}
              </Link>
            </h2>

            <dl className="grid gap-4 border-y border-border py-4 text-sm sm:grid-cols-2">
              <div>
                <dt className="mb-1 text-xs text-muted-foreground">{t('tasks.deadline.label')}</dt>
                <dd className="flex items-center gap-2">
                  <CalendarDays className="h-4 w-4 text-muted-foreground" />
                  {formatCalendarDateDisplay(task.deadline, i18n.language)}
                </dd>
              </div>
              <div>
                <dt className="mb-1 text-xs text-muted-foreground">{t('tasks.detail.assignee')}</dt>
                <dd>
                  {task.assignees.length > 2 ? (
                    <AssigneeAvatarStack assignees={task.assignees} max={3} size="md" />
                  ) : (
                    task.assignees.map((assignee) => assignee.user.fullName).join(', ') || '—'
                  )}
                </dd>
              </div>
            </dl>
          </div>

          <div className="mt-6 grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)_minmax(0,1fr)] gap-6">
            <section
              data-testid="member-task-information-region"
              className="min-h-0 overflow-y-auto overscroll-contain pr-1"
            >
              <section aria-labelledby="member-task-description-heading">
                <h3 id="member-task-description-heading" className="mb-2 text-sm font-semibold">
                  {t('Açıklama')}
                </h3>
                <p className="whitespace-pre-wrap text-sm text-muted-foreground">
                  {task.description || t('Açıklama eklenmemiş.')}
                </p>
              </section>

              {task.scopeItems && task.scopeItems.length > 0 && (
                <section aria-labelledby="member-task-scope-heading" className="mt-6">
                  <h3 id="member-task-scope-heading" className="mb-2 text-sm font-semibold">
                    Kapsam
                  </h3>
                  <ul className="space-y-2 text-sm leading-6 text-foreground/90">
                    {task.scopeItems.map((item, index) => (
                      <li key={`${item}-${index}`} className="flex gap-2">
                        <span
                          aria-hidden="true"
                          className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-primary"
                        />
                        <span>{item}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {task.expectedOutput && (
                <section aria-labelledby="member-task-output-heading" className="mt-6">
                  <h3 id="member-task-output-heading" className="mb-2 text-sm font-semibold">
                    {t('Beklenen çıktı')}
                  </h3>
                  <p className="whitespace-pre-wrap text-sm text-foreground/90">
                    {task.expectedOutput}
                  </p>
                </section>
              )}
            </section>

            <section
              aria-labelledby="member-task-comments-heading"
              data-testid="member-task-comments-region"
              className="flex min-h-0 flex-col overflow-hidden border-t border-border pt-4"
            >
              <h3 id="member-task-comments-heading" className="mb-3 shrink-0 text-sm font-semibold">
                {t('tasks.detail.comments')} ({comments.length})
              </h3>
              {commentsLoading ? (
                <p className="sr-only" role="status">{t('Yükleniyor…')}</p>
              ) : (
                <div
                  data-testid="member-task-comments-scroll"
                  className="min-h-0 flex-1 overflow-y-auto overscroll-contain pr-1"
                >
                  <CommentList comments={comments} />
                </div>
              )}
              {canCommentOnTask(user, task, true) && (
                <div className="shrink-0">
                  <CommentInput taskId={task.id} />
                </div>
              )}
            </section>
          </div>
        </div>
      </aside>
    </>
  );
}

export function DashboardPage() {
  const { t } = useTranslation();
  const user = useAuthStore((s) => s.user);
  const navigate = useNavigate();
  const readiness = useRouteDataReadiness();
  const teamsQuery = useTeams();
  const teams = teamsQuery.data;
  const activeTeamId = useTeamStore((state) => state.activeTeamId);
  const setActiveTeamId = useTeamStore((state) => state.setActiveTeamId);
  const [createOpen, setCreateOpen] = useState(false);
  const [activeTask, setActiveTask] = useState<Task | null>(null);
  const [dashboardTeamId, setDashboardTeamId] = useState<string | null>(() =>
    isCompanyAdmin(user) ? null : activeTeamId,
  );
  const [workflowFilter, setWorkflowFilter] = useState<WorkflowFilter | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [proposeIntent, setProposeIntent] = useState<{
    taskId: string;
    newStatus: TaskStatus;
  } | null>(null);

  const allSortedTeams = useMemo(
    () => [...(teams ?? [])].sort((a, b) => a.name.localeCompare(b.name, 'tr')),
    [teams],
  );
  const sortedTeams = allSortedTeams.slice(0, MAX_RENDERED_RECORDS);
  const selectedDashboardTeamId =
    dashboardTeamId && sortedTeams.some((team) => team.id === dashboardTeamId)
      ? dashboardTeamId
      : null;
  const teamId =
    selectedDashboardTeamId ??
    (isCompanyAdmin(user) && sortedTeams.length > 1 ? null : (sortedTeams[0]?.id ?? null));
  const isAllTeamScope = isCompanyAdmin(user) && dashboardTeamId === null;
  const selectedTeam = sortedTeams.find((t) => t.id === teamId);
  const teamDetailQuery = useTeam(teamId ?? undefined);
  const teamDetail = teamDetailQuery.data?.id === teamId ? teamDetailQuery.data : undefined;
  const currentTeamMember = teamDetail?.members.find((member) => member.userId === user?.id);

  useEffect(() => {
    if (readiness.phase !== 'team-detail') return;
    if (!teamId) {
      readiness.completePhase('team-detail', true);
      return;
    }
    if (teamDetailQuery.data !== undefined) {
      readiness.completePhase('team-detail', !currentTeamMember);
    } else if (teamDetailQuery.isError) {
      readiness.completePhase('team-detail', true);
    }
  }, [currentTeamMember, readiness, teamDetailQuery.data, teamDetailQuery.isError, teamId]);

  const teamMembers = teamDetail?.members ?? [];

  const isTeamAdminOfThisTeam = isCompanyAdmin(user) || currentTeamMember?.role === 'teamAdmin';
  const isMemberSurface = !isCompanyAdmin(user) && !isTeamAdminOfThisTeam;

  const taskFilters = isMemberSurface
    ? {
        ...(teamId ? { teamId } : {}),
        assigneeIds: user?.id ? [user.id] : [],
      }
    : { ...(teamId ? { teamId } : {}) };

  const tasksEnabled =
    Boolean(user?.tenantId) && readiness.tasksEnabled &&
    (isCompanyAdmin(user)
      ? teams !== undefined || teamsQuery.isError
      : Boolean(teamId && currentTeamMember));
  const dashboardTaskFilters = {
    ...taskFilters,
    ...(workflowFilter === 'archived'
      ? { includeArchived: true, archivedOnly: true }
      : workflowFilter
        ? { workflowFilter }
        : {}),
    limit: TASKS_PER_COLUMN,
  };
  const todoTasksQuery = useTasks(
    { ...dashboardTaskFilters, displayStatus: 'todo', includeWorkflowCounts: !isMemberSurface },
    { enabled: tasksEnabled },
  );
  const inProgressTasksQuery = useTasks(
    { ...dashboardTaskFilters, displayStatus: 'in_progress' },
    { enabled: tasksEnabled },
  );
  const doneTasksQuery = useTasks(
    { ...dashboardTaskFilters, displayStatus: 'done' },
    { enabled: tasksEnabled },
  );
  const taskQueries = [todoTasksQuery, inProgressTasksQuery, doneTasksQuery];
  const taskQueriesByStatus = {
    todo: todoTasksQuery,
    in_progress: inProgressTasksQuery,
    done: doneTasksQuery,
  };
  const tasksData = taskQueries.map((query) => query.data);
  const tasksById = new Map<string, Task>();
  for (const task of taskQueries.flatMap((query) => query.data?.tasks ?? EMPTY_TASKS)) {
    const current = tasksById.get(task.id);
    if (!current || task.updatedAt > current.updatedAt) tasksById.set(task.id, task);
  }
  const tasks = [...tasksById.values()];
  const visibleTaskCount = taskQueries.reduce((total, query) => total + (query.data?.total ?? 0), 0);

  const selectedTaskQuery = useTask(selectedTaskId ?? undefined);
  const commentsQuery = useTaskComments(selectedTaskId ?? undefined);

  const updateStatusDirect = useUpdateTaskStatus();
  const proposeStatus = useProposeTaskStatus();

  const grouped: Record<TaskStatus, Task[]> = { todo: [], in_progress: [], done: [] };
  for (const t of tasks) {
    grouped[getDisplayStatus(t, user?.id)].push(t);
  }
  for (const status of Object.keys(grouped) as TaskStatus[]) {
    grouped[status].sort(compareDashboardTasks);
  }

  const isReadinessLoading =
    readiness.phase === 'teams' || readiness.phase === 'team-detail' ||
    (readiness.phase === 'tasks' && taskQueries.some((query, index) =>
      query.fetchStatus === 'idle' && tasksData[index] === undefined,
    ));
  const canInteractWithTasks =
    !isReadinessLoading && !taskQueries.some((query) => query.isLoading);
  const visibleColumns: Record<TaskStatus, Task[]> = { todo: [], in_progress: [], done: [] };
  for (const status of Object.keys(grouped) as TaskStatus[]) {
    visibleColumns[status] = grouped[status].slice(0, TASKS_PER_COLUMN);
  }

  const canCreate = isCompanyAdmin(user) || isTeamAdminOfThisTeam;
  const workflowCounts = todoTasksQuery.data?.workflowCounts ?? {
    pending: 0,
    upcoming: 0,
    today: 0,
    overdue: 0,
    archived: 0,
  };

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 180, tolerance: 8 } }),
    useSensor(KeyboardSensor),
  );

  const handleDragStart = (e: DragStartEvent) => {
    const t = tasks.find((x) => x.id === e.active.id);
    if (t) setActiveTask(t);
  };

  const handleDragEnd = (e: DragEndEvent) => {
    setActiveTask(null);
    const taskId = String(e.active.id);
    const newStatus = e.over?.id as TaskStatus | undefined;
    if (!newStatus || !COLUMNS.some((c) => c.status === newStatus)) return;
    const task = tasks.find((t) => t.id === taskId);
    if (!task || getDisplayStatus(task, user?.id) === newStatus) return;
    if (!canUpdateTaskStatus(user, task, isTeamAdminOfThisTeam)) {
      console.warn('[Dashboard] drag ignored: user lacks permission', {
        taskId,
        userId: user?.id,
      });
      return;
    }

    // Multi-assignee → onay modalı (admin + member); tek-assignee admin → direkt; tek-assignee member → atomik propose.
    if (task.assignees.length > 1) {
      setProposeIntent({ taskId, newStatus });
    } else if (isTeamAdminOfThisTeam) {
      updateStatusDirect.mutate({ taskId, status: newStatus });
    } else {
      proposeStatus.mutate({ taskId, status: newStatus });
    }
  };

  const handleTeamSelect = (nextTeamId: string | null) => {
    setDashboardTeamId(nextTeamId);
    setActiveTeamId(nextTeamId);
    setWorkflowFilter(null);
    setSelectedTaskId(null);
  };

  const handleTaskSelect = (taskId: string) => {
    const isDesktop =
      typeof window === 'undefined' ||
      !window.matchMedia ||
      window.matchMedia('(min-width: 1024px)').matches;
    if (isDesktop) {
      setSelectedTaskId(taskId);
    } else {
      navigate(`/tasks/${taskId}`);
    }
  };

  const selectedTask = selectedTaskQuery.data ?? tasks.find((task) => task.id === selectedTaskId);
  const hasTaskDetail = Boolean(selectedTaskId && selectedTask);
  const heading =
    selectedTeam?.name ??
    (sortedTeams.length === 1
      ? sortedTeams[0].name
      : sortedTeams.length > 1
        ? t('Tüm Takımlar')
        : 'Kanban');

  return (
    <div
      data-testid="dashboard-page"
      className={`p-0 md:p-8 lg:flex lg:h-[calc(100dvh-7.5rem)] lg:min-h-0 lg:flex-col lg:overflow-hidden ${hasTaskDetail ? 'lg:pr-[min(38vw,32rem)]' : ''}`}
    >
      <div className="mb-6 flex min-h-[150px] flex-col gap-4 xl:min-h-0 xl:flex-row xl:items-center xl:justify-between lg:shrink-0">
        <div>
          <h1 className="text-2xl font-semibold">{heading}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{t('{{count}} görev', { count: visibleTaskCount })}</p>
        </div>
        {canCreate && teamId && (
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            data-testid="add-task-button"
            className="h-10 rounded-md bg-primary px-4 text-sm font-medium text-black transition-colors hover:bg-primary-hover"
          >
            {t('+ Görev Ekle')}
          </button>
        )}
      </div>

      {allSortedTeams.length > MAX_RENDERED_RECORDS && (
        <p className="mb-2 text-xs text-muted-foreground lg:shrink-0">{t(RECORD_CAP_MESSAGE)}</p>
      )}
      {!isMemberSurface && (
        <WorkflowStrip
          counts={workflowCounts}
          activeFilter={workflowFilter}
          onSelect={(filter) =>
            setWorkflowFilter((current) => (current === filter ? null : filter))
          }
        />
      )}
      {sortedTeams.length > 1 || isCompanyAdmin(user) ? (
        <div className="mb-6 flex flex-wrap gap-2 lg:shrink-0">
          {isCompanyAdmin(user) && sortedTeams.length > 0 && (
            <button
              type="button"
              onClick={() => handleTeamSelect(null)}
              data-testid="team-tab-all"
              className={`rounded-md border px-3 py-1.5 text-xs transition-colors ${
                isAllTeamScope
                  ? 'border-primary bg-primary text-black'
                  : 'border-border bg-secondary text-secondary-foreground hover:border-primary/50'
              }`}
            >
              {t('Tüm Takımlar')}
            </button>
          )}
          {sortedTeams.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => handleTeamSelect(t.id)}
              data-testid={`team-tab-${t.id}`}
              className={`rounded-md border px-3 py-1.5 text-xs transition-colors ${
                !isAllTeamScope && t.id === teamId
                  ? 'border-primary bg-primary text-black'
                  : 'border-border bg-secondary text-secondary-foreground hover:border-primary/50'
              }`}
            >
              {t.name}
            </button>
          ))}
        </div>
      ) : null}

      <DndContext
        sensors={sensors}
        collisionDetection={dashboardCollisionDetection}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
      >
        <div className="lg:flex lg:min-h-0 lg:flex-1 lg:flex-col lg:overflow-hidden">
          <div className="grid min-h-0 grid-cols-1 gap-6 md:grid-cols-3 lg:h-full lg:min-h-0 lg:flex-1 lg:overflow-hidden">
            {COLUMNS.map((column) => (
              <StatusColumn
                key={column.status}
                column={column}
                tasks={visibleColumns[column.status]}
                isLoading={isReadinessLoading || taskQueriesByStatus[column.status].isLoading}
                userId={user?.id}
                teamId={teamId}
                showTeam={isAllTeamScope}
                selectedTaskId={selectedTaskId}
                onSelectTask={handleTaskSelect}
                draggable={canInteractWithTasks && workflowFilter !== 'archived'}
              />
            ))}
          </div>
          {hasTaskDetail && selectedTask && (
            <MemberTaskDetailPanel
              task={selectedTask}
              comments={commentsQuery.data?.comments ?? []}
              commentsLoading={commentsQuery.isLoading}
              onClose={() => setSelectedTaskId(null)}
              user={user}
            />
          )}
        </div>
        <DragOverlay dropAnimation={null}>
          {activeTask ? (
            <TaskCard
              task={activeTask}
              currentUserId={user?.id}
              showTeam={isAllTeamScope}
              dragOverlay
            />
          ) : null}
        </DragOverlay>
      </DndContext>

      {teamId && teamDetail && (
        <CreateTaskDialog
          open={createOpen}
          onOpenChange={setCreateOpen}
          teamId={teamId}
          members={teamMembers.map((m) => ({
            id: m.userId,
            fullName: m.fullName,
            avatarUrl: m.avatarUrl,
          }))}
        />
      )}

      {proposeIntent &&
        (() => {
          const intentTask = tasks.find((t) => t.id === proposeIntent.taskId);
          if (!intentTask) return null;
          return (
            <ProposeConfirmDialog
              open
              task={intentTask}
              newStatus={proposeIntent.newStatus}
              isProposing={proposeStatus.isPending}
              onCancel={() => setProposeIntent(null)}
              onConfirm={() => {
                proposeStatus.mutate(
                  { taskId: proposeIntent.taskId, status: proposeIntent.newStatus },
                  { onSettled: () => setProposeIntent(null) },
                );
              }}
            />
          );
        })()}
    </div>
  );
}
