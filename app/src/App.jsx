import { useEffect, useState, useRef } from 'react';
import { DndContext, DragOverlay, closestCenter, PointerSensor, useSensor, useSensors } from '@dnd-kit/core';
import { SortableContext, horizontalListSortingStrategy, arrayMove } from '@dnd-kit/sortable';
import { RefreshCw, ChevronDown, ChevronRight, Archive, RotateCcw, Trash2, Plus, X, GripVertical } from 'lucide-react';
import { useStore } from './store';
import Sidebar from './components/Sidebar';
import Column, { taskZoneId } from './components/board/Column';
import TaskCard from './components/board/TaskCard';
import { personName } from './components/shared/Assignee';
import TaskDetail from './components/task/TaskDetail';
import NewTaskModal from './components/task/NewTaskModal';
import NewAgentModal from './components/agent/NewAgentModal';
import EditAgentModal from './components/agent/EditAgentModal';
import TemplatesModal from './components/agent/TemplatesModal';
import SettingsPage from './components/settings/SettingsPage';
import LoginPage from './components/LoginPage';
import { COLUMN, PRESET_COLUMN_COLORS } from './constants/columns';

function LoadingScreen() {
  return (
    <div className="min-h-screen bg-surface-0 flex items-center justify-center">
      <div className="flex flex-col items-center gap-3">
        <div className="w-10 h-10 rounded-xl bg-accent/10 border border-accent/20 flex items-center justify-center">
          <img src="/favicon.png" alt="AutoKan" width={16} height={16} className="animate-spin-slow" />
        </div>
        <div className="flex items-center gap-2 text-gray-600 text-sm">
          <RefreshCw size={11} className="animate-spin" />
          Loading…
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const {
    columns, tasks, agents, roles, boardMembers, loading, load, moveTask, updateTask,
    selectedTask, showNewTask, showNewAgent, showTemplates, editingAgent,
    unarchiveColumn, deleteColumn, createColumn, updateColumn, reorderColumnsLocally,
    currentPage, theme, setDraggingAgent,
    user, authLoading, initAuth,
  } = useStore();

  const [dragging, setDragging] = useState(null);
  const [dragError, setDragError] = useState('');
  const [dragSuccess, setDragSuccess] = useState('');
  const [showArchivedCols, setShowArchivedCols] = useState(false);
  const [addingColumn, setAddingColumn] = useState(false);
  const [newColName, setNewColName] = useState('');
  const [newColColor, setNewColColor] = useState(PRESET_COLUMN_COLORS[0]);
  const [addColError, setAddColError] = useState('');
  const newColInputRef = useRef(null);

  const allActiveColumns = columns.filter(c => !c.archived_at);
  const activeColumns = allActiveColumns.filter(c =>
    c.id !== COLUMN.UNASSIGNED || tasks.some(t => t.column_id === COLUMN.UNASSIGNED)
  );
  const archivedColumns = columns.filter(c => !!c.archived_at && c.id !== COLUMN.UNASSIGNED);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } })
  );

  // Bootstrap auth on mount; detect invite token and task deep-link in URL first
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const token = params.get('invite');
    const taskId = params.get('task');
    if (token) useStore.getState().setInviteToken(token);
    if (taskId) useStore.getState()._setPendingTaskId(taskId);
    if (token || taskId) window.history.replaceState({}, '', window.location.pathname);
    initAuth();
  }, []);

  // Load board data once authenticated
  useEffect(() => {
    if (user) { load(); }
  }, [user]);

  // Apply persisted theme on mount
  useEffect(() => {
    const isLight = theme === 'light' || (theme === 'system' && window.matchMedia('(prefers-color-scheme: light)').matches);
    document.documentElement.classList.toggle('light', isLight);
  }, [theme]);

  // SSE — real-time push updates from server (replaces polling)
  useEffect(() => {
    if (!user) return;
    const { applySSEEvent, refreshTasks } = useStore.getState();
    let es;
    let lostConnection = false;
    let reconnectTimer;

    function connect() {
      const token = localStorage.getItem('fa_token');
      const url = `/api/events${token ? `?token=${encodeURIComponent(token)}` : ''}`;
      es = new EventSource(url);

      const handle = (e) => {
        try { applySSEEvent(e.type, JSON.parse(e.data)); } catch {}
      };
      ['task_updated', 'task_archived', 'task_deleted', 'reload', 'notification'].forEach(evt =>
        es.addEventListener(evt, handle)
      );

      es.onopen = () => {
        if (lostConnection) refreshTasks().catch(() => {});
        lostConnection = false;
      };
      es.onerror = () => {
        lostConnection = true;
        es.close();
        reconnectTimer = setTimeout(connect, 3000);
      };
    }

    connect();
    return () => {
      clearTimeout(reconnectTimer);
      if (es) es.close();
    };
  }, [user]);

  function canAssignAgent(agent, columnId) {
    if (!agent || agent.id === 'human') return true;
    if (columnId === COLUMN.UNASSIGNED) return true;
    const coveringRoles = roles.filter(r =>
      r.type === 'column_access' && (r.allowed_column_ids || []).includes(columnId)
    );
    if (coveringRoles.length === 0) return true;
    const roleIds = agent.role_ids || [];
    if (roleIds.includes('role_access_any')) return true;
    return coveringRoles.some(r => roleIds.includes(r.id));
  }

  function handleDragStart({ active }) {
    const agent = agents.find(a => a.id === active.id);
    if (agent) {
      setDragging({ type: 'agent', agent });
      setDraggingAgent(true);
      return;
    }
    const col = activeColumns.find(c => c.id === active.id);
    if (col) {
      setDragging({ type: 'column', col });
    } else {
      setDragging({ type: 'task', task: tasks.find(t => t.id === active.id) || null });
    }
  }

  function openAddColumn() {
    setNewColName('');
    setNewColColor(PRESET_COLUMN_COLORS[0]);
    setAddColError('');
    setAddingColumn(true);
    setTimeout(() => newColInputRef.current?.focus(), 50);
  }

  function cancelAddColumn() {
    setAddingColumn(false);
    setAddColError('');
  }

  async function submitAddColumn(e) {
    e?.preventDefault();
    const name = newColName.trim();
    if (!name) { setAddColError('Name is required'); return; }
    try {
      await createColumn({ name, color: newColColor });
      setAddingColumn(false);
      setNewColName('');
      setAddColError('');
    } catch (err) {
      setAddColError(err.response?.data?.error || 'Failed to create column');
    }
  }

  async function handleDragEnd({ active, over }) {
    const prevDragging = dragging;
    setDragging(null);
    setDraggingAgent(false);

    if (!over) return;

    if (prevDragging?.type === 'agent') {
      const rawId = over.id.startsWith('agent-drop:') ? over.id.slice(11) : over.id;
      const task = tasks.find(t => t.id === rawId);
      if (!task) return;
      const agent = prevDragging.agent;
      if (!canAssignAgent(agent, task.column_id)) {
        setDragError(`${agent.name} does not have the required role for this column.`);
        setTimeout(() => setDragError(''), 3500);
        return;
      }
      try {
        await updateTask(task.id, { assigned_agent_id: agent.id });
        setDragSuccess(`${agent.name} assigned to "${task.title}"`);
        setTimeout(() => setDragSuccess(''), 3500);
      } catch (err) {
        setDragError(err.response?.data?.error || 'Failed to assign agent.');
        setTimeout(() => setDragError(''), 3500);
      }
      return;
    }

    if (active.id === over.id) return;

    const isDraggingColumn = activeColumns.some(c => c.id === active.id);
    if (isDraggingColumn) {
      let overColId = over.id;
      if (over.id.startsWith('zone:')) {
        overColId = over.id.slice(5);
      } else if (!activeColumns.some(c => c.id === over.id)) {
        overColId = tasks.find(t => t.id === over.id)?.column_id ?? over.id;
      }

      const oldIndex = activeColumns.findIndex(c => c.id === active.id);
      const newIndex = activeColumns.findIndex(c => c.id === overColId);
      if (oldIndex === -1 || newIndex === -1 || oldIndex === newIndex) return;

      const reordered = arrayMove(activeColumns, oldIndex, newIndex);
      reorderColumnsLocally(reordered.map(c => c.id));

      await Promise.all(
        reordered.map((col, idx) =>
          col.position !== idx ? updateColumn(col.id, { position: idx }).catch(() => {}) : null
        ).filter(Boolean)
      );
      return;
    }

    let targetColumnId;
    if (over.id.startsWith('zone:')) {
      targetColumnId = over.id.slice(5);
    } else {
      targetColumnId = columns.find(c => c.id === over.id)?.id
        || tasks.find(t => t.id === over.id)?.column_id;
    }

    if (targetColumnId) {
      const task = tasks.find(t => t.id === active.id);
      if (task?.column_id !== targetColumnId) {
        try {
          const updated = await moveTask(active.id, targetColumnId);
          const agentName = id => agents.find(a => a.id === id)?.name || 'The agent';
          const hasOwner = updated.assigned_agent_id || updated.assigned_user_id;
          const newOwner = updated.assigned_agent_id !== task?.assigned_agent_id || updated.assigned_user_id !== task?.assigned_user_id;
          if (newOwner) {
            const person = boardMembers.find(m => m.user_id === updated.assigned_user_id);
            setDragSuccess(hasOwner
              ? `Given back to ${person ? personName(person) : agentName(updated.assigned_agent_id)}, who worked on it here before`
              : `${agentName(task?.assigned_agent_id)} was unassigned because it does not work in ${columns.find(c => c.id === targetColumnId)?.name}`);
            setTimeout(() => setDragSuccess(''), 4000);
          }
        } catch (err) {
          setDragError(err.response?.data?.error || 'Could not move the task.');
          setTimeout(() => setDragError(''), 4000);
        }
      }
    }
  }

  // ── Auth gate ────────────────────────────────────────────────
  if (authLoading) return <LoadingScreen />;
  if (!user) {
    const inviteToken = useStore.getState().inviteToken;
    return <LoginPage inviteToken={inviteToken} />;
  }

  if (currentPage === 'settings') {
    return <SettingsPage />;
  }

  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter}
      onDragStart={handleDragStart} onDragEnd={handleDragEnd}>
    <div className="flex h-screen overflow-hidden bg-surface-0 font-sans">
      <Sidebar />

      {/* Main */}
      <div className="flex-1 flex flex-col overflow-hidden relative">
        {loading && (
          <div className="absolute top-3 right-4 z-10">
            <RefreshCw size={11} className="text-gray-600 animate-spin" />
          </div>
        )}
        {/* Board */}
        <div>
          <div className="flex-1 overflow-x-auto overflow-y-hidden">
            <div className="flex flex-col h-full">
              <div className="flex gap-4 flex-1 overflow-y-hidden p-5 min-w-max">
                <SortableContext items={activeColumns.map(c => c.id)} strategy={horizontalListSortingStrategy}>
                  {activeColumns.map(col => (
                    <Column
                      key={col.id}
                      column={col}
                      tasks={tasks.filter(t => t.column_id === col.id)}
                    />
                  ))}
                </SortableContext>
                {/* Add Column */}
                {addingColumn ? (
                  <div className="flex flex-col w-72 shrink-0">
                    <form onSubmit={submitAddColumn} className="bg-surface-2 border border-border rounded-xl p-3 flex flex-col gap-2.5">
                      <div className="flex items-center justify-between mb-0.5">
                        <span className="text-xs font-medium text-gray-500 uppercase tracking-wide">New Column</span>
                        <button type="button" onClick={cancelAddColumn} className="text-gray-400 hover:text-gray-200 p-0.5">
                          <X size={11} />
                        </button>
                      </div>
                      <input
                        ref={newColInputRef}
                        value={newColName}
                        onChange={e => { setNewColName(e.target.value); setAddColError(''); }}
                        onKeyDown={e => e.key === 'Escape' && cancelAddColumn()}
                        placeholder="Column name"
                        className="w-full bg-surface-3 border border-border rounded-lg px-2.5 py-1.5 text-sm text-gray-200 placeholder-gray-600 outline-none focus:border-accent/50 transition-colors"
                      />
                      <div className="flex flex-wrap gap-1.5">
                        {PRESET_COLUMN_COLORS.map(c => (
                          <button
                            key={c}
                            type="button"
                            onClick={() => setNewColColor(c)}
                            className={`w-5 h-5 rounded-full transition-all ${newColColor === c ? 'ring-2 ring-offset-1 ring-offset-surface-2 ring-white/60 scale-110' : 'opacity-60 hover:opacity-100'}`}
                            style={{ background: c }}
                          />
                        ))}
                      </div>
                      {addColError && <p className="text-xs text-red-400">{addColError}</p>}
                      <button
                        type="submit"
                        className="w-full py-1.5 text-sm font-medium text-white bg-accent hover:bg-accent/80 rounded-lg transition-colors"
                      >
                        Add Column
                      </button>
                    </form>
                  </div>
                ) : (
                  <div className="flex flex-col w-16 shrink-0 justify-start pt-0">
                    <button
                      onClick={openAddColumn}
                      className="flex flex-col items-center justify-center gap-1.5 h-16 w-16 rounded-xl border border-dashed border-border text-gray-400 hover:text-gray-200 hover:border-gray-500 transition-colors"
                      title="Add column"
                    >
                      <Plus size={14} className="text-accent" />
                    </button>
                  </div>
                )}
              </div>
              {/* Archived columns strip */}
              {archivedColumns.length > 0 && (
                <div className="shrink-0 border-t border-border bg-surface-1/50 px-5 py-2">
                  <button
                    onClick={() => setShowArchivedCols(v => !v)}
                    className="flex items-center gap-2 text-sm text-gray-400 hover:text-gray-200 transition-colors"
                  >
                    {showArchivedCols ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                    <Archive size={11} className="text-amber-400" />
                    Archived columns ({archivedColumns.length})
                  </button>
                  {showArchivedCols && (
                    <div className="flex flex-wrap gap-2 mt-2">
                      {archivedColumns.map(col => (
                        <div key={col.id} className="flex items-center gap-2 px-3 py-1.5 bg-surface-2 border border-border rounded-lg opacity-60 hover:opacity-100 transition-opacity">
                          <div className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: col.color }} />
                          <span className="text-sm text-gray-400">{col.name}</span>
                          <span className="text-xs text-gray-600">{tasks.filter(t => t.column_id === col.id).length} tasks</span>
                          <button onClick={() => unarchiveColumn(col.id)} title="Restore column"
                            className="p-0.5 text-accent hover:text-accent/80 transition-colors">
                            <RotateCcw size={11} />
                          </button>
                          <button onClick={() => deleteColumn(col.id)} title="Delete column permanently"
                            className="p-0.5 text-gray-400 hover:text-red-400 transition-colors">
                            <Trash2 size={11} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          <DragOverlay>
            {dragging?.type === 'task' && dragging.task && <TaskCard task={dragging.task} />}
            {dragging?.type === 'column' && (
              <div className="flex items-center gap-2 px-3 py-2 bg-surface-2 border border-border rounded-xl shadow-xl opacity-90 w-72">
                <GripVertical size={13} className="text-gray-500" />
                <span className="text-sm font-semibold text-gray-200">{dragging.col.name}</span>
                <span className="text-sm text-gray-600 bg-surface-3 px-1.5 py-0.5 rounded-md ml-auto">
                  {tasks.filter(t => t.column_id === dragging.col.id).length}
                </span>
              </div>
            )}
            {dragging?.type === 'agent' && (
              <div className="flex items-center gap-2 px-3 py-1.5 bg-surface-2 border border-accent/40 rounded-xl shadow-xl opacity-90">
                <div className="w-5 h-5 rounded-full flex items-center justify-center text-white text-xs font-bold shrink-0"
                     style={{ background: dragging.agent.color }}>
                  {dragging.agent.name[0]}
                </div>
                <span className="text-sm font-medium text-gray-200">{dragging.agent.name}</span>
              </div>
            )}
          </DragOverlay>
        </div>
      </div>

      {selectedTask && <TaskDetail />}

      {showNewTask && <NewTaskModal />}
      {showNewAgent && <NewAgentModal />}
      {editingAgent && <EditAgentModal />}
      {showTemplates && <TemplatesModal />}

      {dragError && (
        <div className="fixed bottom-5 left-1/2 -translate-x-1/2 z-50 bg-surface-2 border border-red-500/30 text-red-300 text-sm rounded-xl px-4 py-2.5 shadow-xl">
          {dragError}
        </div>
      )}
      {dragSuccess && (
        <div className="fixed bottom-5 left-1/2 -translate-x-1/2 z-50 bg-surface-2 border border-accent/30 text-accent text-sm rounded-xl px-4 py-2.5 shadow-xl">
          {dragSuccess}
        </div>
      )}
    </div>
    </DndContext>
  );
}
