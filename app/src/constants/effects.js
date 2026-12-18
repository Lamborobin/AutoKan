// Human wording for effect ids. The ids themselves come from the server
// (services/effects.js plus the action registry) — this only supplies
// labels, so an id with no entry here still renders as its raw id rather than
// vanishing when a new action is registered.
export const EFFECT_LABELS = {
  notify_human_action: 'Tell the board members when a person is needed',
  notify_all: "Notify all users, if the instructions ask for it",
  git_push: "Push the task's own branch",
  git_push_shared: 'Push straight to shared branches such as main, without review',
  pr_create: 'Open a pull request',
  pr_merge: 'Merge the pull request',
};

export function effectLabel(id) {
  return EFFECT_LABELS[id] || id;
}
