import { useState, type FormEvent } from 'react';
import { Plus, Send, X } from 'lucide-react';
import type { TaskPriority, TaskStatus } from '@24hours/shared';
import { useAppStore } from '../../store/appStore';

interface NewTaskModalProps {
  open: boolean;
  onClose: () => void;
}

export function NewTaskModal({ open, onClose }: NewTaskModalProps) {
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const createTask = useAppStore((s) => s.createTask);
  const handoffTask = useAppStore((s) => s.handoffTask);

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [priority, setPriority] = useState<TaskPriority>('medium');
  const [status, setStatus] = useState<TaskStatus>('inbox');
  const [labelsInput, setLabelsInput] = useState('');
  const [branchName, setBranchName] = useState('');
  const [dispatchToDev, setDispatchToDev] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  if (!open || !activeWorkspace) return null;

  const devPane = activeWorkspace.panes.find((p) => p.role === 'dev') ?? activeWorkspace.panes[0];

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    setSubmitting(true);
    try {
      const labels = labelsInput
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      const created = await createTask({
        title: title.trim(),
        description: description.trim(),
        priority,
        status: dispatchToDev ? 'active' : status,
        labels,
        branchName: branchName.trim() || undefined,
      });

      if (created && dispatchToDev && devPane) {
        await handoffTask(created.id, {
          toPaneId: devPane.id,
          kind: 'assign',
          message: `Task [${created.title}]: ${created.description || 'Please inspect and implement according to repo conventions.'}`,
          respectDraftShield: true,
        });
      }

      if (created) {
        setTitle('');
        setDescription('');
        setLabelsInput('');
        setBranchName('');
        setDispatchToDev(false);
        onClose();
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      data-testid="new-task-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-lg rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
          <h3 className="text-sm font-semibold text-[var(--text-primary)]">Create Task</h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 p-5">
          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              Title
            </label>
            <input
              type="text"
              autoFocus
              required
              data-testid="task-title-input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Fix WebSocket reconnect race on workspace switch"
              className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] px-3 py-2 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-emerald-500 focus:outline-none"
            />
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              Description & Context
            </label>
            <textarea
              rows={4}
              data-testid="task-desc-input"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Describe the issue, expected outcome, or constraints..."
              className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] px-3 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-emerald-500 focus:outline-none"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                Priority
              </label>
              <select
                data-testid="task-priority-select"
                value={priority}
                onChange={(e) => setPriority(e.target.value as TaskPriority)}
                className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-emerald-500 focus:outline-none"
              >
                <option value="low">Low</option>
                <option value="medium">Medium</option>
                <option value="high">High</option>
                <option value="urgent">Urgent</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                Initial Column
              </label>
              <select
                data-testid="task-status-select"
                value={status}
                onChange={(e) => setStatus(e.target.value as TaskStatus)}
                className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-emerald-500 focus:outline-none"
              >
                <option value="inbox">Inbox / 待拍板</option>
                <option value="active">In Progress / 开发中</option>
                <option value="review">Review & Verify / 复核中</option>
                <option value="ready">Ready to Merge / 待合入</option>
                <option value="done">Done / 已完成</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                Labels (comma-separated)
              </label>
              <input
                type="text"
                value={labelsInput}
                onChange={(e) => setLabelsInput(e.target.value)}
                placeholder="bug, backend"
                className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-emerald-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                Branch (optional)
              </label>
              <input
                type="text"
                value={branchName}
                onChange={(e) => setBranchName(e.target.value)}
                placeholder="auto-generated worktree branch"
                className="font-mono-code w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-emerald-500 focus:outline-none"
              />
            </div>
          </div>

          {devPane && (
            <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-3 py-2 text-xs text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={dispatchToDev}
                onChange={(e) => setDispatchToDev(e.target.checked)}
                className="h-3.5 w-3.5 accent-emerald-500"
              />
              <Send className="h-3.5 w-3.5 text-emerald-500" />
              <span>Dispatch immediately to {devPane.name} pane</span>
            </label>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-[var(--border-subtle)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
            >
              Cancel
            </button>
            <button
              type="submit"
              data-testid="create-task-submit"
              disabled={submitting || !title.trim()}
              className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{submitting ? 'Creating...' : 'Create Task'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
