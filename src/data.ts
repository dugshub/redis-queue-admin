import { Queue } from 'bullmq';
import IORedis from 'ioredis';

export interface QueueRow {
  readonly name: string;
  readonly wait: number;
  readonly active: number;
  readonly delayed: number;
  readonly failed: number;
  readonly completed: number;
  readonly paused: boolean;
  readonly schedulers: number;
  /** failures / completions in the recency window (24h) — the zsets are
   * timestamp-scored, so this is a cheap ZCOUNT */
  readonly failedRecent: number;
  readonly completedRecent: number;
}

export const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface SchedulerInfo {
  readonly key: string;
  readonly every?: string;
  readonly pattern?: string;
  readonly next?: number;
}

export interface JobBrief {
  readonly id: string;
  readonly name: string;
  readonly attempts?: number;
  /** for failed jobs: how long ago it failed */
  readonly ageMs?: number;
  /** for active jobs: how long it has been running */
  readonly runtimeMs?: number;
  /** first line of failedReason */
  readonly reason?: string;
}

export interface QueueDetails {
  readonly workers: number;
  readonly failed: JobBrief[];
  readonly active: JobBrief[];
  readonly oldestWaitMs?: number;
}

// One server-side pass: SCAN for queues + count every state in a single
// round-trip — the TUI refreshes on an interval, so this must stay cheap
// (~100ms for the whole cluster) instead of ~10 calls × N queues.
// ARGV[1] = recency floor (ms epoch) for the windowed failed/completed counts.
const SCAN_LUA = `
local floor=ARGV[1]
local res={}
local cur="0"
repeat
  local s=redis.call("SCAN",cur,"MATCH","bull:*:meta","COUNT","1000")
  cur=s[1]
  for _,key in ipairs(s[2]) do
    local q=string.sub(key,6,#key-5)
    local b="bull:"..q
    res[#res+1]=q
    res[#res+1]=redis.call("LLEN",b..":wait")
    res[#res+1]=redis.call("LLEN",b..":active")
    res[#res+1]=redis.call("ZCARD",b..":delayed")
    res[#res+1]=redis.call("ZCARD",b..":failed")
    res[#res+1]=redis.call("ZCARD",b..":completed")
    res[#res+1]=redis.call("HGET",b..":meta","paused") or 0
    res[#res+1]=redis.call("ZCARD",b..":repeat")
    res[#res+1]=redis.call("ZCOUNT",b..":failed",floor,"+inf")
    res[#res+1]=redis.call("ZCOUNT",b..":completed",floor,"+inf")
  end
until cur=="0"
return res
`;

// Per-queue forensics in ONE round-trip with HMGET of only the fields we
// render — never the job's data payload (payloads can be arbitrarily large;
// pulling them over the tunnel is what made the detail pane take seconds).
// ARGV: [1]=queue, [2]=max failed briefs, [3]=reason truncation length.
const DETAIL_LUA = `
local q=ARGV[1]
local b="bull:"..q
local out={}
local failed={}
local ids=redis.call("ZREVRANGE",b..":failed",0,tonumber(ARGV[2])-1)
for _,id in ipairs(ids) do
  local v=redis.call("HMGET",b..":"..id,"name","attemptsMade","failedReason","finishedOn")
  failed[#failed+1]={id,v[1] or "",v[2] or "0",string.sub(v[3] or "",1,tonumber(ARGV[3])),v[4] or "0"}
end
local active={}
local aids=redis.call("LRANGE",b..":active",0,4)
for _,id in ipairs(aids) do
  local v=redis.call("HMGET",b..":"..id,"name","processedOn")
  active[#active+1]={id,v[1] or "",v[2] or "0"}
end
-- oldest waiting: bullmq LPUSHes new jobs, so the oldest is at the TAIL
local oldestTs=""
local wid=redis.call("LINDEX",b..":wait",-1)
if wid then
  local ts=redis.call("HGET",b..":"..wid,"timestamp")
  if ts then oldestTs=ts end
end
out.failed=failed
out.active=active
out.oldestTs=oldestTs
return cjson.encode(out)
`;

// Single-job inspection: HMGET the displayed fields with server-side
// truncation — payloads can be arbitrarily large; never ship more than the
// inspector renders. ARGV: [1]=queue, [2]=job id.
const JOB_LUA = `
local k="bull:"..ARGV[1]..":"..ARGV[2]
local v=redis.call("HMGET",k,"name","attemptsMade","failedReason","stacktrace","timestamp","processedOn","finishedOn","data")
local out={}
out.name=v[1] or ""
out.attempts=v[2] or "0"
out.reason=string.sub(v[3] or "",1,1500)
out.stack=string.sub(v[4] or "",1,4000)
out.ts=v[5] or "0"
out.started=v[6] or "0"
out.finished=v[7] or "0"
out.data=string.sub(v[8] or "",1,1200)
return cjson.encode(out)
`;

export interface JobDetail {
  readonly id: string;
  readonly name: string;
  readonly attempts: number;
  readonly reason: string;
  readonly stackLines: ReadonlyArray<string>;
  /** truncated raw payload JSON */
  readonly data: string;
  /** time spent queued before a worker picked it up */
  readonly waitedMs?: number;
  /** how long the run lasted before failing */
  readonly ranMs?: number;
}

export interface ConnectionOpts {
  readonly host: string;
  readonly port: number;
}

export function connectionFromEnv(): ConnectionOpts {
  const host = process.env.REDIS_HOST;
  const port = process.env.REDIS_PORT;
  if (!host || !port) {
    throw new Error(
      'REDIS_HOST and REDIS_PORT must be set (launch via `just redis [env] tui`)',
    );
  }
  return { host, port: Number(port) };
}

export class QueueAdmin {
  private readonly redis: IORedis;
  private readonly queues = new Map<string, Queue>();

  constructor(private readonly opts: ConnectionOpts) {
    this.redis = new IORedis({
      host: opts.host,
      port: opts.port,
      maxRetriesPerRequest: null,
      lazyConnect: false,
    });
  }

  async snapshot(): Promise<QueueRow[]> {
    const floor = Date.now() - RECENT_WINDOW_MS;
    const flat = (await this.redis.eval(SCAN_LUA, 0, String(floor))) as Array<
      string | number
    >;
    const rows: QueueRow[] = [];
    for (let i = 0; i + 9 < flat.length; i += 10) {
      rows.push({
        name: String(flat[i]),
        wait: Number(flat[i + 1] ?? 0),
        active: Number(flat[i + 2] ?? 0),
        delayed: Number(flat[i + 3] ?? 0),
        failed: Number(flat[i + 4] ?? 0),
        completed: Number(flat[i + 5] ?? 0),
        paused: String(flat[i + 6] ?? '0') === '1',
        schedulers: Number(flat[i + 7] ?? 0),
        failedRecent: Number(flat[i + 8] ?? 0),
        completedRecent: Number(flat[i + 9] ?? 0),
      });
    }
    rows.sort((a, b) => a.name.localeCompare(b.name));
    return rows;
  }

  private q(name: string): Queue {
    const existing = this.queues.get(name);
    if (existing) return existing;
    const queue = new Queue(name, {
      connection: {
        host: this.opts.host,
        port: this.opts.port,
        maxRetriesPerRequest: null,
      },
    });
    this.queues.set(name, queue);
    return queue;
  }

  async pause(name: string): Promise<void> {
    await this.q(name).pause();
  }

  async resume(name: string): Promise<void> {
    await this.q(name).resume();
  }

  /** Remove waiting + delayed jobs. Keeps schedulers — they will re-seed. */
  async drain(name: string): Promise<void> {
    await this.q(name).drain(true);
  }

  async cleanFailed(name: string): Promise<number> {
    const removed = await this.q(name).clean(0, 1_000_000, 'failed');
    return removed.length;
  }

  /** Re-enqueue every failed job (oldest first). Returns how many were queued. */
  async retryFailed(name: string): Promise<number> {
    const q = this.q(name);
    const count = await q.getJobCountByTypes('failed');
    await q.retryJobs({ state: 'failed' });
    return count;
  }

  /** Inspect one job: reason, stack, payload, timings — server-truncated. */
  async jobDetail(name: string, id: string): Promise<JobDetail> {
    const raw = (await this.redis.eval(JOB_LUA, 0, name, id)) as string;
    const p = JSON.parse(raw) as {
      name: string;
      attempts: string;
      reason: string;
      stack: string;
      ts: string;
      started: string;
      finished: string;
      data: string;
    };
    // stacktrace is a JSON array of stack strings; tolerate truncation
    let stackLines: string[] = [];
    try {
      const arr = JSON.parse(p.stack) as unknown;
      if (Array.isArray(arr) && typeof arr[0] === 'string') {
        stackLines = arr[0].split('\n').slice(0, 8);
      }
    } catch {
      stackLines = p.stack ? p.stack.split('\\n').slice(0, 8) : [];
    }
    const ts = Number(p.ts);
    const started = Number(p.started);
    const finished = Number(p.finished);
    return {
      id,
      name: p.name,
      attempts: Number(p.attempts),
      reason: p.reason,
      stackLines,
      data: p.data,
      ...(started > 0 && ts > 0 ? { waitedMs: started - ts } : {}),
      ...(finished > 0 && started > 0 ? { ranMs: finished - started } : {}),
    };
  }

  /** Re-enqueue ONE failed job. */
  async retryJob(name: string, id: string): Promise<void> {
    const job = await this.q(name).getJob(id);
    if (!job) throw new Error(`job ${id} not found on ${name}`);
    await job.retry();
  }

  /** Delete ONE job record. */
  async removeJob(name: string, id: string): Promise<void> {
    const job = await this.q(name).getJob(id);
    if (!job) throw new Error(`job ${id} not found on ${name}`);
    await job.remove();
  }

  /**
   * Scheduler-first teardown: removing the repeatable
   * BEFORE obliterate, otherwise the schedule re-seeds the queue instantly.
   */
  async obliterate(name: string): Promise<void> {
    const queue = this.q(name);
    for (const s of await queue.getJobSchedulers()) {
      await queue.removeJobScheduler(s.key);
    }
    await queue.obliterate({ force: true });
  }

  /**
   * Per-queue forensics for the detail pane: in-flight jobs with runtimes
   * (stuck detection), backlog staleness, and the newest failures with their
   * error reasons — all in ONE Lua round-trip that never touches job data
   * payloads. Workers (CLIENT LIST) is the only extra command.
   */
  async details(name: string, maxFailed = 8): Promise<QueueDetails> {
    const q = this.q(name);
    const [workers, raw] = await Promise.all([
      q.getWorkers().catch(() => []),
      this.redis.eval(
        DETAIL_LUA,
        0,
        name,
        String(maxFailed),
        '400',
      ) as Promise<string>,
    ]);
    const parsed = JSON.parse(raw) as {
      failed: unknown;
      active: unknown;
      oldestTs: string;
    };
    // cjson encodes empty Lua tables as {} — coerce to arrays
    const failedRows = Array.isArray(parsed.failed) ? parsed.failed : [];
    const activeRows = Array.isArray(parsed.active) ? parsed.active : [];
    const now = Date.now();
    const oldestTs = Number(parsed.oldestTs);
    return {
      workers: workers.length,
      failed: failedRows.map((r: string[]) => {
        const finishedOn = Number(r[4]);
        const reason = (r[3] ?? '').split('\n')[0] ?? '';
        return {
          id: String(r[0] ?? '?'),
          name: String(r[1] ?? ''),
          attempts: Number(r[2] ?? 0),
          ...(finishedOn > 0 ? { ageMs: now - finishedOn } : {}),
          ...(reason ? { reason } : {}),
        };
      }),
      active: activeRows.map((r: string[]) => {
        const processedOn = Number(r[2]);
        return {
          id: String(r[0] ?? '?'),
          name: String(r[1] ?? ''),
          ...(processedOn > 0 ? { runtimeMs: now - processedOn } : {}),
        };
      }),
      ...(oldestTs > 0 ? { oldestWaitMs: now - oldestTs } : {}),
    };
  }

  async schedulers(name: string): Promise<SchedulerInfo[]> {
    const list = await this.q(name).getJobSchedulers();
    return list.map((s) => ({
      key: s.key,
      ...(s.every != null ? { every: String(s.every) } : {}),
      ...(s.pattern != null ? { pattern: String(s.pattern) } : {}),
      ...(s.next != null ? { next: Number(s.next) } : {}),
    }));
  }

  async close(): Promise<void> {
    await Promise.all([...this.queues.values()].map((q) => q.close()));
    this.redis.disconnect();
  }
}
