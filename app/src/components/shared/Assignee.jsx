import { useStore } from '../../store';

export const personName = person => `${person.first_name || ''} ${person.last_name || ''}`.trim() || person.user_email || person.email;

export function AssigneeSelect({ agentId, userId, columnId, onChange, disabled, className }) {
  const { agents, roles, boardMembers } = useStore();
  const people = boardMembers.filter(m => m.user_id);
  const coveringRoles = roles.filter(r => r.type === 'column_access' && (r.allowed_column_ids || []).includes(columnId));
  const eligibleAgents = agents.filter(a => {
    if (!a.active) return false;
    const roleIds = a.role_ids || [];
    return coveringRoles.length === 0 || roleIds.includes('role_access_any') || coveringRoles.some(r => roleIds.includes(r.id));
  });

  function handleChange(value) {
    const [kind, id] = value.split(':');
    onChange({
      assigned_agent_id: kind === 'agent' ? id : null,
      assigned_user_id: kind === 'user' ? id : null,
    });
  }

  return (
    <select
      aria-label="Assigned to"
      value={userId ? `user:${userId}` : agentId ? `agent:${agentId}` : ''}
      onChange={e => handleChange(e.target.value)}
      disabled={disabled}
      className={className}
    >
      <option value="">Unassigned</option>
      {people.length > 0 && (
        <optgroup label="People">
          {people.map(m => <option key={m.user_id} value={`user:${m.user_id}`}>{personName(m)}</option>)}
        </optgroup>
      )}
      {eligibleAgents.length > 0 && (
        <optgroup label="Agents">
          {eligibleAgents.map(a => <option key={a.id} value={`agent:${a.id}`}>{a.name}</option>)}
        </optgroup>
      )}
    </select>
  );
}

export function AssigneeAvatar({ task }) {
  const { agents, users, boardMembers } = useStore();
  const agent = agents.find(a => a.id === task.assigned_agent_id);
  const person = task.assigned_user_id
    && (boardMembers.find(m => m.user_id === task.assigned_user_id) || users.find(u => u.id === task.assigned_user_id));

  if (person?.picture) {
    return <img src={person.picture} alt={personName(person)} title={personName(person)} className="w-4 h-4 rounded-full" />;
  }
  if (!person && !agent) return null;
  const name = person ? personName(person) : agent.name;
  return (
    <div
      title={name}
      className={`w-4 h-4 rounded-full flex items-center justify-center text-white text-xs font-bold ${person ? 'bg-surface-4' : ''}`}
      style={person ? undefined : { background: agent.color }}
    >
      {name[0].toUpperCase()}
    </div>
  );
}
