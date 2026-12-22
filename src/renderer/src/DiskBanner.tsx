// Free-space banner (C-13, FRS §23): amber below 2 GB, red below 500 MB (runs are refused there).
import { useEffect, useState } from 'react';
import { invoke } from './api';
import type { IpcResponse } from '../../shared/ipc';

const POLL_MS = 60_000;

export function DiskBanner() {
  const [disk, setDisk] = useState<IpcResponse<'disk.status'> | null>(null);
  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (!document.hidden) {
        try {
          const d = await invoke('disk.status', {});
          if (!stop) setDisk(d);
        } catch {
          // the app-level alert reports IPC failures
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
  if (!disk || disk.level === 'ok' || disk.free === null) return null;
  const free = formatBytes(disk.free);
  return disk.level === 'critical' ? (
    <div className="readonly" role="alert" data-testid="disk-banner">
      <p>
        <strong>Disk almost full ({free} free).</strong> Runs are blocked until at least 500 MB is free on the data folder&apos;s disk.
      </p>
    </div>
  ) : (
    <div className="warnings" role="status" data-testid="disk-banner">
      <p>
        <strong>Disk space is low ({free} free).</strong> Below 500 MB runs are blocked. Old traces and videos are cleaned up automatically.
      </p>
    </div>
  );
}

function formatBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.round(n / 1024 ** 2)} MB`;
}
