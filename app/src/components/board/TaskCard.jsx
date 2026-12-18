import { useSortable } from '@dnd-kit/sortable';
import { useDroppable } from '@dnd-kit/core';
import { CSS } from '@dnd-kit/utilities';
import { AlertTriangle, Clock, Loader2, Lock } from 'lucide-react';
import { formatDistanceToNow } from 'date-fns';
import { useStore } from '../../store';
import { AssigneeAvatar } from '../shared/Assignee';
import StopRunButton from '../shared/StopRunButton';
import { PRIORITY_STYLES } from '../../constants/tasks';
import { getChecklistProgress } from '../../utils/checklist';

export default function TaskCard({ task }) {
  const { setSelectedTask, isDraggingAgent } = useStore();
  const isLocked = task.is_locked;
  const planningProgress = getChecklistProgress(task.pm_checklist);

  const { attributes, listeners, setNodeRef: setSortableRef, transform, transition, isDragging } = useSortable({
    id: task.id,
    disabled: isLocked,
  });

  // Separate drop zone for agent assignment — always enabled so dnd-kit registers it
  // before the drag activates (disabled prop causes deregistration which misses the drop)
  const { setNodeRef: setDropRef, isOver } = useDroppable({
    id: `agent-drop:${task.id}`,
  });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.4 : 1,
  };

  const tags = Array.isArray(task.tags) ? task.tags : [];

  // A description-less Backlog task is a "needs attention" draft (e.g. from a task
  // split) — it can't be planned until someone says what it actually covers.
  const needsAttention = task.column_id === 'col_backlog'
    && !(task.description && task.description.trim())
    && task.pm_approval_status !== 'approved';

  return (
    <div
      ref={node => { setSortableRef(node); setDropRef(node); }}
      style={style}
      {...attributes}
      {...(isLocked ? {} : listeners)}
      onClick={() => setSelectedTask(task)}
      className={`group relative bg-surface-2 border rounded-xl p-4 transition-all duration-150 animate-slide-in select-none
        ${isLocked
          ? 'border-amber-500/25 cursor-pointer'
          : isDraggingAgent && isOver
            ? 'border-accent/60 bg-accent/5 cursor-copy'
            : isDraggingAgent
              ? 'border-border/60 cursor-copy'
              : 'border-border cursor-grab hover:border-accent/40 hover:bg-surface-3'
        }`}
    >
      {/* Agent drop hint overlay */}
      {isDraggingAgent && isOver && (
        <div className="absolute inset-0 rounded-xl border-2 border-accent/40 border-dashed pointer-events-none z-10 flex items-center justify-center">
          <span className="text-xs font-medium text-accent bg-surface-2/90 px-2 py-1 rounded-lg">
            Drop to assign
          </span>
        </div>
      )}

      {task.is_running && (
        <div className="flex items-center justify-between gap-2 mb-2.5 pl-2 pr-1 py-1 bg-surface-3 border border-border rounded-md">
          <span className="flex items-center gap-1.5 text-xs font-medium text-gray-300">
            <Loader2 size={12} className="animate-spin shrink-0" />
            {task.running_step || 'Agent working'}
          </span>
          <StopRunButton taskId={task.id} />
        </div>
      )}

      {/* Lock banner — matches the amber "Planning in progress" banner in TaskDetail */}
      {isLocked && (
        <div className="flex items-center gap-1.5 mb-2.5 px-2 py-1 bg-amber-500/10 border border-amber-500/20 rounded-md">
          <Lock size={12} className="text-amber-400 shrink-0" />
          <span className="text-xs font-medium text-amber-400">Locked · Planning phase</span>
        </div>
      )}

      {/* Needs-attention banner — draft task awaiting a description */}
      {needsAttention && !isLocked && (
        <div className="flex items-center gap-1.5 mb-2.5 px-2 py-1 bg-amber-500/10 border border-amber-500/20 rounded-md">
          <AlertTriangle size={12} className="text-amber-400 shrink-0" />
          <span className="text-xs font-medium text-amber-400">Needs attention · add a description</span>
        </div>
      )}

      {/* Header */}
      <div className="flex items-start justify-between gap-2 mb-2">
        <span className="text-sm font-medium text-gray-100 leading-snug line-clamp-2 flex-1">
          {task.title}
        </span>
        {task.requires_human_action === 1 && (
          <AlertTriangle size={14} className="text-amber-400 shrink-0 mt-0.5" />
        )}
      </div>

      {/* Description */}
      {task.description && (
        <p className="text-sm text-gray-500 line-clamp-2 mb-3 leading-relaxed">
          {task.description}
        </p>
      )}

      {/* Planning progress — per-role bar derived from the PM's checklist. Hidden until
          the PM has written at least one item; cleared (and hidden again) once the
          human hits Approve — see POST /tasks/:id/approve. */}
      {planningProgress.total > 0 && (
        <div className="mb-3">
          <div className="flex justify-between items-center mb-1">
            <span className="text-xs text-gray-400">Planning</span>
            <span className="text-xs font-medium text-gray-300">
              {planningProgress.resolved}/{planningProgress.total} &middot; {planningProgress.percent}%
            </span>
          </div>
          <div className="h-1 bg-surface-4 rounded-full overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-300 ${
                planningProgress.percent === 100 ? 'bg-emerald-500' : 'bg-accent'
              }`}
              style={{ width: `${planningProgress.percent}%` }}
            />
          </div>
        </div>
      )}

      {/* Progress */}
      {task.is_running && task.progress > 0 && (
        <div className="mb-3">
          <div className="flex justify-between items-center mb-1">
            <span className="text-xs text-gray-400">Progress</span>
            <span className="text-xs font-medium text-gray-300">{task.progress}%</span>
          </div>
          <div className="h-1 bg-surface-4 rounded-full overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-300 ${
                task.progress === 100 ? 'bg-emerald-500' : 'bg-accent'
              }`}
              style={{ width: `${task.progress}%` }}
            />
          </div>
        </div>
      )}

      {/* Tags */}
      {tags.length > 0 && (
        <div className="flex flex-wrap gap-1 mb-3">
          {tags.slice(0, 3).map(tag => (
            <span key={tag} className="tag bg-surface-4 text-gray-400">{tag}</span>
          ))}
          {tags.length > 3 && (
            <span className="tag bg-surface-4 text-gray-500">+{tags.length - 3}</span>
          )}
        </div>
      )}

      {/* Footer */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className={`tag ${PRIORITY_STYLES[task.priority] || PRIORITY_STYLES.medium}`}>
            {task.priority}
          </span>
        </div>

        <div className="flex items-center gap-2 text-xs text-gray-400">
          <AssigneeAvatar task={task} />
          <span className="flex items-center gap-1">
            <Clock size={12} />
            {formatDistanceToNow(new Date(task.created_at.replace(' ', 'T') + 'Z'), { addSuffix: true })}
          </span>
        </div>
      </div>
    </div>
  );
}
