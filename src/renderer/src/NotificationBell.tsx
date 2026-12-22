// Notification centre (C-11, PRD §4): bell with an unread count and a panel of recent entries.
// Polls the main process while the window is visible; opening the panel marks everything read.
import { useEffect, useRef, useState } from 'react';
import { invoke } from './api';
import type { IpcResponse } from '../../shared/ipc';

type Item = IpcResponse<'notifications.list'>['items'][number];

const POLL_MS = 2000;
const KIND_LABEL: Record<Item['kind'], string> = {
  'input-needed': 'Needs input',
  'job-failed': 'Failed',
  'job-finished': 'Finished',
  'approval-pending': 'Approval',
  problem: 'Problem',
};

export function NotificationBell() {
  const [items, setItems] = useState<Item[]>([]);
  const [unread, setUnread] = useState(0);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (!document.hidden) {
        try {
          const r = await invoke('notifications.list', {});
          if (stop) return;
          setItems(r.items);
          setUnread(r.unread);
        } catch {
          // the app-level alert reports IPC failures; the bell just keeps its last state
        }
      }
      if (!stop) timer = setTimeout(() => void tick(), POLL_MS);
    };
    void tick();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && unread > 0) {
      invoke('notifications.markRead', {}).then(
        (r) => setUnread(r.unread),
        () => undefined,
      );
    }
  };

  return (
    <div className="notif" ref={box}>
      <button className="notif-button" onClick={toggle} aria-expanded={open} aria-haspopup="true" aria-label={unread ? `Notifications, ${unread} unread` : 'Notifications'} data-testid="notif-bell">
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
          <path d="M6 9a6 6 0 1 1 12 0c0 5 2 6.5 2 6.5H4S6 14 6 9Z M10 19a2 2 0 0 0 4 0" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        {unread > 0 && (
          <span className="notif-count" data-testid="notif-count">
            {unread > 99 ? '99+' : unread}
          </span>
        )}
      </button>
      {open && (
        <div className="notif-panel" role="dialog" aria-label="Notifications" data-testid="notif-panel">
          <div className="notif-head">Notifications</div>
          {items.length === 0 ? (
            <p className="notif-empty">Nothing yet. Finished and failed jobs, input requests and approvals show up here.</p>
          ) : (
            <ul className="notif-list">
              {items.map((n) => (
                <li key={n.id} className={`notif-item kind-${n.kind}${n.read ? '' : ' unread'}${n.resolved ? ' resolved' : ''}`}>
                  <div className="notif-meta">
                    <span className="notif-kind">{n.resolved ? 'Done' : KIND_LABEL[n.kind]}</span>
                    {n.project && <span className="notif-project">{n.project}</span>}
                    <time dateTime={n.createdAt}>{timeAgo(n.createdAt)}</time>
                  </div>
                  <div className="notif-title">{n.title}</div>
                  {n.body && <div className="notif-body">{n.body}</div>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function timeAgo(iso: string): string {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}
