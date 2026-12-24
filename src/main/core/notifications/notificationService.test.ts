import { describe, expect, it } from 'vitest';
import { JobRunner, JobWaitError, type JobContext } from '../jobs/jobRunner';
import { NotificationService, notifyJobs, type DesktopSink } from './notificationService';

const tick = () => new Promise((r) => setTimeout(r, 0));

function fakeDesktop(opts: { focused?: boolean; supported?: boolean; throws?: boolean } = {}) {
  const shown: { title: string; body: string; click: () => void }[] = [];
  const sink: DesktopSink & { focused: boolean } = {
    focused: opts.focused ?? false,
    isSupported: () => opts.supported ?? true,
    isAppFocused() {
      return this.focused;
    },
    show: (n, onClick) => {
      if (opts.throws) throw new Error('no notification centre');
      shown.push({ ...n, click: onClick });
    },
  };
  return { sink, shown };
}

describe('NotificationService', () => {
  it('keeps entries newest first, counts unread and marks read', () => {
    const svc = new NotificationService();
    const a = svc.add({ kind: 'job-finished', title: 'A', body: 'a' });
    const b = svc.add({ kind: 'job-failed', title: 'B', body: 'b' });
    expect(svc.list().map((i) => i.id)).toEqual([b.id, a.id]);
    expect(svc.unread()).toBe(2);
    expect(svc.markRead([a.id])).toBe(1);
    expect(svc.markRead()).toBe(0);
  });

  it('returns copies: callers cannot change stored entries', () => {
    const svc = new NotificationService();
    svc.add({ kind: 'problem', title: 'T', body: 'b' });
    svc.list()[0]!.read = true;
    expect(svc.unread()).toBe(1);
  });

  it('caps the list and forgets keys of dropped entries', () => {
    const svc = new NotificationService({ max: 3 });
    svc.add({ kind: 'problem', title: 'old', body: '', key: 'k' });
    for (let i = 0; i < 3; i++) svc.add({ kind: 'problem', title: `n${i}`, body: '' });
    expect(svc.list().map((i) => i.title)).toEqual(['n2', 'n1', 'n0']);
    expect(svc.resolve('k')).toBe(false);
  });

  it('a key replaces the earlier entry', () => {
    const svc = new NotificationService();
    svc.add({ kind: 'job-failed', title: 'first', body: '', key: 'job:1' });
    svc.add({ kind: 'job-failed', title: 'second', body: '', key: 'job:1' });
    expect(svc.list().map((i) => i.title)).toEqual(['second']);
  });

  it('clips long text', () => {
    const svc = new NotificationService();
    const n = svc.add({ kind: 'problem', title: 'x'.repeat(500), body: 'y'.repeat(5000) });
    expect(n.title.length).toBe(200);
    expect(n.body.length).toBe(2000);
  });

  describe('desktop', () => {
    it('shows only when the app is not focused, except input requests', () => {
      const { sink, shown } = fakeDesktop({ focused: true });
      const svc = new NotificationService({ desktop: sink });
      svc.add({ kind: 'job-failed', title: 'Run failed', body: 'ECONNREFUSED https://staging.example.com/secret-path' });
      expect(shown).toHaveLength(0);
      svc.add({ kind: 'input-needed', title: 'OTP needed', body: 'Enter OTP', desktopBody: 'Enter OTP' });
      expect(shown.map((s) => s.title)).toEqual(['OTP needed']);
      sink.focused = false;
      svc.add({ kind: 'job-failed', title: 'Run failed', body: 'ECONNREFUSED https://staging.example.com/secret-path' });
      expect(shown).toHaveLength(2);
    });

    it('never puts the in-app body (job errors) on the desktop banner', () => {
      const { sink, shown } = fakeDesktop();
      const svc = new NotificationService({ desktop: sink });
      svc.add({ kind: 'job-failed', title: 'Run failed', body: 'error at /Users/qa/secret' });
      expect(shown[0]!.body).toBe('Open QA Workbench for details.');
    });

    it('a click marks the entry read and activates the app', () => {
      const { sink, shown } = fakeDesktop();
      const activated: string[] = [];
      const svc = new NotificationService({ desktop: sink, onActivate: (n) => activated.push(n.id) });
      const n = svc.add({ kind: 'job-finished', title: 'Done', body: '' });
      shown[0]!.click();
      expect(activated).toEqual([n.id]);
      expect(svc.unread()).toBe(0);
    });

    it('an unsupported or failing desktop still records the entry', () => {
      for (const d of [fakeDesktop({ supported: false }), fakeDesktop({ throws: true })]) {
        const svc = new NotificationService({ desktop: d.sink });
        expect(() => svc.add({ kind: 'problem', title: 'T', body: '' })).not.toThrow();
        expect(svc.list()).toHaveLength(1);
        expect(d.shown).toHaveLength(0);
      }
    });
  });
});

describe('notifyJobs', () => {
  function setup() {
    const runner = new JobRunner();
    const ctxs = new Map<string, JobContext<unknown>>();
    const ends = new Map<string, { ok: (v?: unknown) => void; fail: (e: Error) => void }>();
    runner.register('run', {
      writesData: false,
      locks: () => [],
      run: (ctx) =>
        new Promise((ok, fail) => {
          ctxs.set(ctx.jobId, ctx);
          ends.set(ctx.jobId, { ok, fail });
          ctx.signal.addEventListener('abort', () => fail(new Error('aborted')));
        }),
    });
    runner.register('index.refresh', { writesData: false, locks: () => [], run: async () => 'ok' });
    const svc = new NotificationService();
    const off = notifyJobs(runner, svc, { label: (t) => (t === 'run' ? 'Test run' : t), quietOnSuccess: new Set(['index.refresh']) });
    return { runner, svc, ctxs, ends, off };
  }

  it('notifies on success and on failure (masked error), not on start or cancel', async () => {
    const { runner, svc, ends } = setup();
    const a = runner.submit('run', 'demo');
    const b = runner.submit('run', 'demo');
    const c = runner.submit('run', 'demo');
    await tick();
    expect(svc.list()).toHaveLength(0);
    ends.get(a)!.ok();
    ends.get(b)!.fail(new Error('login page did not load'));
    runner.cancel(c);
    await tick();
    const items = svc.list();
    expect(items.map((i) => [i.kind, i.title, i.jobId])).toEqual([
      ['job-failed', 'Test run failed', b],
      ['job-finished', 'Test run finished', a],
    ]);
    expect(items[0]!.body).toBe('login page did not load');
    expect(items[0]!.project).toBe('demo');
  });

  it('job errors arrive masked', async () => {
    const { runner, svc, ends, ctxs } = setup();
    const a = runner.submit('run', null);
    await tick();
    ctxs.get(a)!.mask('hunter2');
    ends.get(a)!.fail(new Error('login failed for password hunter2'));
    await tick();
    expect(svc.list()[0]!.body).not.toContain('hunter2');
  });

  it('quiet job types do not notify on success', async () => {
    const { runner, svc } = setup();
    runner.submit('index.refresh', null);
    await tick();
    await tick();
    expect(svc.list()).toHaveLength(0);
  });

  it('an input request notifies once and is resolved when answered', async () => {
    const { runner, svc, ctxs } = setup();
    const a = runner.submit('run', 'demo');
    await tick();
    const answer = ctxs.get(a)!.askUser('Enter the OTP for TC-12 (account qa.member1)', { secret: true });
    await tick();
    let items = svc.list();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'input-needed', title: 'Test run needs your input', body: 'Enter the OTP for TC-12 (account qa.member1)', resolved: false });
    const promptId = runner.get(a)!.prompt!.promptId;
    expect(runner.respond(a, promptId, '123456')).toBe(true);
    expect(await answer).toBe('123456');
    items = svc.list();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ resolved: true, read: true });
    expect(JSON.stringify(items)).not.toContain('123456');
  });

  it('an open input request is resolved when the job is cancelled', async () => {
    const { runner, svc, ctxs } = setup();
    const a = runner.submit('run', 'demo');
    await tick();
    void ctxs.get(a)!.askUser('Enter OTP').catch(() => undefined);
    await tick();
    runner.cancel(a);
    await tick();
    expect(svc.list()).toMatchObject([{ kind: 'input-needed', resolved: true }]);
  });

  it('a parked job (quota) notifies with its message and is resolved when retried', async () => {
    const { runner, svc, ends } = setup();
    const a = runner.submit('run', 'demo');
    await tick();
    ends.get(a)!.fail(new JobWaitError('AI quota reached — try again later', new Date('2026-12-24T15:00:00Z')));
    await tick();
    expect(svc.list()).toMatchObject([{ kind: 'input-needed', title: 'Test run is waiting', body: 'AI quota reached — try again later (from 2026-12-24T15:00:00.000Z)', resolved: false, jobId: a }]);
    const b = runner.retry(a)!;
    await tick();
    expect(svc.list().find((i) => i.jobId === a)).toMatchObject({ resolved: true });
    ends.get(b)!.fail(new JobWaitError('AI quota reached — try again later'));
    await tick();
    expect(svc.list().find((i) => i.jobId === b)).toMatchObject({ body: 'AI quota reached — try again later', resolved: false });
  });

  it('a second prompt resolves the first and adds its own entry', async () => {
    const { runner, svc, ctxs } = setup();
    const a = runner.submit('run', 'demo');
    await tick();
    const ctx = ctxs.get(a)!;
    void ctx.askUser('first');
    await tick();
    runner.respond(a, runner.get(a)!.prompt!.promptId, 'x');
    void ctx.askUser('second');
    await tick();
    expect(svc.list().map((i) => [i.body, i.resolved])).toEqual([
      ['second', false],
      ['first', true],
    ]);
  });

  it('unsubscribe stops notifications', async () => {
    const { runner, svc, ends, off } = setup();
    off();
    const a = runner.submit('run', null);
    await tick();
    ends.get(a)!.ok();
    await tick();
    expect(svc.list()).toHaveLength(0);
  });
});
