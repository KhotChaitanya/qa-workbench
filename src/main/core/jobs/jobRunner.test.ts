import { describe, expect, it } from 'vitest';
import { JobError, JobRunner, JobWaitError, projectLock, type JobContext, type JobEvent } from './jobRunner';

/** A job whose end the test controls. */
function gate() {
  let open!: (v?: unknown) => void;
  let fail!: (e: Error) => void;
  const done = new Promise((res, rej) => ((open = res), (fail = rej)));
  return { done, open, fail };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

function setup(opts: ConstructorParameters<typeof JobRunner>[0] = {}) {
  const runner = new JobRunner(opts);
  const gates = new Map<string, ReturnType<typeof gate>>();
  const ctxs = new Map<string, JobContext<unknown>>();
  const order: string[] = [];
  const controlled = async (ctx: JobContext<unknown>) => {
    const g = gate();
    gates.set(ctx.jobId, g);
    ctxs.set(ctx.jobId, ctx);
    order.push(ctx.jobId);
    ctx.signal.addEventListener('abort', () => g.fail(new Error('aborted')));
    return g.done;
  };
  // AI jobs and source sync share the project lock (FRS §3.3).
  runner.register('ai', { writesData: true, locks: (p) => [projectLock(p!)], run: controlled });
  runner.register('sync', { writesData: true, locks: (p) => [projectLock(p!)], run: controlled });
  // A run takes no project lock but a role lock (single-session apps, design §3.2).
  runner.register('run', { writesData: true, locks: (p, params) => [`role:${p}:${(params as { role: string }).role}`], run: controlled });
  runner.register('jira', { writesData: false, locks: () => [], run: controlled });
  return { runner, gates, ctxs, order, status: (id: string) => runner.get(id)!.status };
}

describe('per-project lock', () => {
  it('runs one AI job per project; others queue; other projects run in parallel', async () => {
    const { runner, gates, status } = setup();
    const a1 = runner.submit('ai', 'demo');
    const a2 = runner.submit('ai', 'demo');
    const b1 = runner.submit('ai', 'shop');
    expect([status(a1), status(a2), status(b1)]).toEqual(['running', 'queued', 'running']);
    gates.get(a1)!.open('ok');
    await runner.wait(a1);
    expect(status(a1)).toBe('succeeded');
    expect(status(a2)).toBe('running');
    expect(runner.get(a1)!.result).toBe('ok');
  });

  it('source sync takes the same lock as AI jobs', async () => {
    const { runner, gates, status } = setup();
    const ai = runner.submit('ai', 'demo');
    const sync = runner.submit('sync', 'demo');
    expect(status(sync)).toBe('queued');
    gates.get(ai)!.open();
    await runner.wait(ai);
    expect(status(sync)).toBe('running');
  });

  it('jobs with other locks are not held up by the project lock', () => {
    const { runner, status } = setup();
    runner.submit('ai', 'demo');
    expect(status(runner.submit('run', 'demo', { role: 'admin' }))).toBe('running');
    expect(status(runner.submit('run', 'demo', { role: 'admin' }))).toBe('queued');
    expect(status(runner.submit('jira', 'demo'))).toBe('running');
  });

  it('first come, first served: a later job does not overtake an earlier one for the same lock', async () => {
    const r = new JobRunner();
    const gates = new Map<string, ReturnType<typeof gate>>();
    const run = async (ctx: JobContext<unknown>) => {
      const g = gate();
      gates.set(ctx.jobId, g);
      return g.done;
    };
    r.register('ab', { writesData: true, locks: () => ['project:a', 'project:b'], run });
    r.register('a', { writesData: true, locks: () => ['project:a'], run });
    r.register('b', { writesData: true, locks: () => ['project:b'], run });
    const a = r.submit('a', 'a');
    const ab = r.submit('ab', null); // needs a (busy) and b (free): waits
    const b = r.submit('b', 'b'); // b is free, but ab asked first: must wait too
    expect([r.get(a)!.status, r.get(ab)!.status, r.get(b)!.status]).toEqual(['running', 'queued', 'queued']);
    gates.get(a)!.open();
    await r.wait(a);
    expect([r.get(ab)!.status, r.get(b)!.status]).toEqual(['running', 'queued']);
  });
});

describe('outcomes', () => {
  it('a failing job is recorded as failed, releases its lock and never throws out of the runner', async () => {
    const { runner, gates, status } = setup();
    const a = runner.submit('ai', 'demo');
    const b = runner.submit('ai', 'demo');
    gates.get(a)!.fail(new Error('agent crashed'));
    const info = await runner.wait(a);
    expect(info).toMatchObject({ status: 'failed', error: 'agent crashed' });
    expect(info.endedAt).not.toBeNull();
    expect(status(b)).toBe('running');
  });

  it('a job that throws synchronously fails cleanly', async () => {
    const r = new JobRunner();
    r.register('bad', { writesData: false, locks: () => ['x'], run: () => { throw new Error('sync throw'); } });
    expect(await r.wait(r.submit('bad', null))).toMatchObject({ status: 'failed', error: 'sync throw' });
  });

  it('unknown types are refused; writing jobs are refused while the data folder is read-only', () => {
    let readOnly = false;
    const { runner } = setup({ isReadOnly: () => readOnly });
    expect(() => runner.submit('nope', 'demo')).toThrow(/Unknown job type/);
    readOnly = true;
    expect(() => runner.submit('ai', 'demo')).toThrow(JobError);
    expect(() => runner.submit('ai', 'demo')).toThrow(/read-only/);
    expect(runner.get(runner.submit('jira', 'demo'))!.status).toBe('running');
  });

  it('a throwing event listener does not break the queue', async () => {
    const { runner, gates } = setup();
    runner.onEvent(() => {
      throw new Error('listener bug');
    });
    const a = runner.submit('ai', 'demo');
    gates.get(a)!.open();
    expect((await runner.wait(a)).status).toBe('succeeded');
  });
});

describe('cancel', () => {
  it('a queued job is cancelled at once and never starts', async () => {
    const { runner, order } = setup();
    const a = runner.submit('ai', 'demo');
    const b = runner.submit('ai', 'demo');
    expect(runner.cancel(b)).toBe(true);
    expect((await runner.wait(b)).status).toBe('cancelled');
    expect(order).toEqual([a]);
    expect(runner.cancel(b)).toBe(false);
  });

  it('a running job gets its signal aborted and ends as cancelled, even if it then throws', async () => {
    const { runner, ctxs, status } = setup();
    const a = runner.submit('ai', 'demo');
    const b = runner.submit('ai', 'demo');
    expect(runner.cancel(a)).toBe(true);
    expect(ctxs.get(a)!.signal.aborted).toBe(true);
    expect(await runner.wait(a)).toMatchObject({ status: 'cancelled', error: null });
    expect(status(b)).toBe('running');
  });

  it('shutdown cancels everything, waits for running jobs and refuses new ones', async () => {
    const { runner } = setup();
    const ids = [runner.submit('ai', 'demo'), runner.submit('ai', 'demo'), runner.submit('ai', 'shop')];
    await runner.shutdown();
    expect(ids.map((id) => runner.get(id)!.status)).toEqual(['cancelled', 'cancelled', 'cancelled']);
    expect(() => runner.submit('ai', 'demo')).toThrow(/closing/);
  });
});

describe('waiting for the QA (OTP)', () => {
  it('askUser shows waiting-for-user with the prompt; respond resumes the job', async () => {
    const r = new JobRunner();
    r.register('otp', { writesData: false, locks: () => [], run: async (ctx) => `got ${await ctx.askUser('Enter the OTP', { secret: true })}` });
    const id = r.submit('otp', 'demo');
    await tick();
    const info = r.get(id)!;
    expect(info.status).toBe('waiting-for-user');
    expect(info.prompt).toMatchObject({ message: 'Enter the OTP', secret: true });
    expect(r.respond(id, 'wrong-prompt', '1')).toBe(false);
    expect(r.respond(id, info.prompt!.promptId, '123456')).toBe(true);
    expect(await r.wait(id)).toMatchObject({ status: 'succeeded', result: 'got 123456', prompt: null });
    expect(r.logOf(id).join('\n')).not.toContain('123456');
  });

  it('cancel while waiting rejects the question and ends as cancelled', async () => {
    const r = new JobRunner();
    r.register('otp', { writesData: false, locks: () => [], run: async (ctx) => ctx.askUser('OTP?') });
    const id = r.submit('otp', 'demo');
    await tick();
    r.cancel(id);
    expect((await r.wait(id)).status).toBe('cancelled');
  });

  it('a job that drops its question does not cause an unhandled rejection when it ends', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      const r = new JobRunner();
      r.register('drop', { writesData: false, locks: () => [], run: async (ctx) => { void ctx.askUser('ignored'); return 'done'; } });
      expect((await r.wait(r.submit('drop', null))).status).toBe('succeeded');
      await tick();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('events, log and history', () => {
  it('emits status, log and progress events; caps the log; ignores output after the end', async () => {
    const events: JobEvent[] = [];
    const r = new JobRunner({ maxLogLines: 3 });
    r.onEvent((e) => events.push(e));
    let late!: JobContext<unknown>;
    r.register('chatty', {
      writesData: false,
      locks: () => [],
      run: async (ctx) => {
        late = ctx;
        for (let i = 1; i <= 5; i++) ctx.log(`line ${i}`);
        ctx.progress(1.7);
        return null;
      },
    });
    const id = r.submit('chatty', null);
    await r.wait(id);
    late.log('after end');
    expect(r.logOf(id)).toEqual(['line 3', 'line 4', 'line 5']);
    expect(events.filter((e) => e.kind === 'status').map((e) => (e.kind === 'status' ? e.job.status : ''))).toEqual(['queued', 'running', 'succeeded']);
    expect(events.find((e) => e.kind === 'progress')).toMatchObject({ progress: 1 });
  });

  it('keeps only the newest finished jobs', async () => {
    const r = new JobRunner({ keepFinished: 2 });
    r.register('quick', { writesData: false, locks: () => [], run: async () => null });
    const ids = [];
    for (let i = 0; i < 4; i++) {
      const id = r.submit('quick', null);
      await r.wait(id);
      ids.push(id);
    }
    expect(r.list().map((j) => j.id)).toEqual(ids.slice(2));
    await expect(r.wait(ids[0]!)).rejects.toThrow(/No job/);
  });

  it('refuses a duplicate job type', () => {
    const r = new JobRunner();
    r.register('x', { writesData: false, locks: () => [], run: async () => null });
    expect(() => r.register('x', { writesData: false, locks: () => [], run: async () => null })).toThrow(/already registered/);
  });
});

describe('parked jobs (JobWaitError: AI quota reached)', () => {
  const until = new Date('2026-12-24T15:00:00Z');
  function quota(times = 1) {
    const runner = new JobRunner();
    let runs = 0;
    const seen: unknown[] = [];
    runner.register('ai', {
      writesData: true,
      locks: (p) => [projectLock(p!)],
      run: async (ctx) => {
        runs++;
        seen.push(ctx.params);
        if (runs <= times) throw new JobWaitError('AI quota reached — try again later', until);
        return 'done';
      },
    });
    runner.register('other', { writesData: true, locks: (p) => [projectLock(p!)], run: async () => 'ok' });
    return { runner, runs: () => runs, seen };
  }

  it('parks as waiting-for-user without its lock; other jobs of the project run', async () => {
    const { runner } = quota();
    const id = runner.submit('ai', 'demo', { task: 't' });
    await tick();
    expect(runner.get(id)).toMatchObject({ status: 'waiting-for-user', error: null, prompt: null, parked: { message: 'AI quota reached — try again later', until: '2026-12-24T15:00:00.000Z' } });
    expect(runner.get(id)!.endedAt).not.toBeNull();
    const other = runner.submit('other', 'demo');
    expect((await runner.wait(other)).status).toBe('succeeded');
  });

  it('retry starts a fresh job with the same parameters; the parked one ends as cancelled', async () => {
    const { runner, seen } = quota();
    const id = runner.submit('ai', 'demo', { task: 't' });
    await tick();
    const next = runner.retry(id)!;
    expect(next).not.toBe(id);
    expect(await runner.wait(id)).toMatchObject({ status: 'cancelled', error: `Retried as job ${next}`, parked: null });
    expect(await runner.wait(next)).toMatchObject({ status: 'succeeded', result: 'done', retryOf: id, project: 'demo', type: 'ai' });
    expect(seen).toEqual([{ task: 't' }, { task: 't' }]);
  });

  it('a job that parks again can be retried again; retry of a job that is not parked does nothing', async () => {
    const { runner } = quota(2);
    const id = runner.submit('ai', 'demo');
    await tick();
    const second = runner.retry(id)!;
    await tick();
    expect(runner.get(second)!.status).toBe('waiting-for-user');
    expect(runner.retry(id)).toBeNull(); // already retried
    const third = runner.retry(second)!;
    expect((await runner.wait(third)).status).toBe('succeeded');
    expect(runner.retry(third)).toBeNull();
    expect(runner.retry('nope')).toBeNull();
  });

  it('cancel ends a parked job; shutdown ends parked jobs too', async () => {
    const { runner } = quota(5);
    const a = runner.submit('ai', 'demo');
    const b = runner.submit('ai', 'shop');
    await tick();
    expect(runner.cancel(a)).toBe(true);
    expect(await runner.wait(a)).toMatchObject({ status: 'cancelled', error: null, parked: null });
    expect(runner.cancel(a)).toBe(false);
    await runner.shutdown();
    expect(runner.get(b)!.status).toBe('cancelled');
  });

  it('a retry that cannot be queued leaves the job parked', async () => {
    let ro = false;
    const runner = new JobRunner({ isReadOnly: () => ro });
    runner.register('ai', { writesData: true, locks: () => [], run: async () => { throw new JobWaitError('wait'); } });
    const id = runner.submit('ai', 'demo');
    await tick();
    ro = true;
    expect(() => runner.retry(id)).toThrow(/read-only/);
    expect(runner.get(id)).toMatchObject({ status: 'waiting-for-user', parked: { message: 'wait', until: null } });
  });

  it('a wait error while cancelling or closing is not a park', async () => {
    const runner = new JobRunner();
    runner.register('ai', {
      writesData: true,
      locks: () => [],
      run: (ctx) => new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new JobWaitError('wait')))),
    });
    const id = runner.submit('ai', 'demo');
    runner.cancel(id);
    expect((await runner.wait(id)).status).toBe('cancelled');
  });

  it('the parked message is masked like other job text', async () => {
    const runner = new JobRunner({ secretValues: () => ['Secret#1'] });
    runner.register('ai', { writesData: true, locks: () => [], run: async () => { throw new JobWaitError('quota for Secret#1', new Date('bad')); } });
    const id = runner.submit('ai', 'demo');
    await tick();
    expect(runner.get(id)!.parked).toEqual({ message: 'quota for ***', until: null });
  });
});
