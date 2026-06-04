import { Box, render, Text, useApp, useInput, useStdout } from 'ink';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  connectionFromEnv,
  type JobDetail,
  QueueAdmin,
  type QueueDetails,
  type QueueRow,
  type SchedulerInfo,
} from './data.js';

const ENV = process.env.QENV ?? 'unknown';
const REFRESH_MS = 2_000;

type ActionId =
  | 'pause'
  | 'resume'
  | 'drain'
  | 'cleanFailed'
  | 'retryFailed'
  | 'obliterate'
  | 'retryJob'
  | 'removeJob';

interface PendingAction {
  readonly action: ActionId;
  readonly queue: string;
  readonly jobId?: string;
  /** obliterate demands retyping the queue name; the rest take y/N */
  readonly confirmByName: boolean;
}

const ACTION_NAME: Record<ActionId, string> = {
  pause: 'pause',
  resume: 'resume',
  retryFailed: 'retry failed',
  cleanFailed: 'clean failed',
  drain: 'drain',
  obliterate: 'OBLITERATE',
  retryJob: 'retry job',
  removeJob: 'delete job',
};

const ACTION_DESC: Record<ActionId, string> = {
  pause: 'stop consuming — jobs keep queueing',
  resume: 'start consuming again',
  retryFailed: 're-enqueue every failed job',
  cleanFailed: 'delete failed job records',
  drain: 'remove waiting+delayed — schedulers re-seed',
  obliterate: 'remove schedulers, then EVERYTHING',
  retryJob: 're-enqueue this one job',
  removeJob: 'delete this one job record',
};

interface DetailState {
  readonly queue: string;
  readonly sched: SchedulerInfo[];
  readonly data: QueueDetails;
}

function envColor(): string {
  // env names are user-defined: anything that smells like production screams
  if (/prod|live/i.test(ENV)) return 'red';
  if (ENV === 'local') return 'green';
  return 'yellow';
}

function fmtNext(ms?: number): string {
  if (!ms) return '';
  const d = new Date(ms);
  return `${d.toLocaleTimeString()}`;
}

function fmtDur(ms?: number): string {
  if (ms == null) return '';
  const s = Math.round(ms / 1000);
  if (s < 1) return `${ms}ms`;
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

function App({ admin }: { readonly admin: QueueAdmin }) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [rows, setRows] = useState<QueueRow[]>([]);
  const [selName, setSelName] = useState<string>('');
  const [filter, setFilter] = useState('');
  const [filterMode, setFilterMode] = useState(false);
  // lazygit-style pane focus: ↑↓ move within the focused pane, ←→/tab cycle
  // between panes (list → failures → actions). Browsing can never trigger an
  // action — crossing into a pane, then confirming, is always deliberate.
  const [focus, setFocus] = useState<'list' | 'failures' | 'actions'>('list');
  const [actIdx, setActIdx] = useState(0);
  // failure selection/expansion is tracked by job id — indices shift as new
  // failures arrive on the 2s tick
  const [failSelId, setFailSelId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [jobDetail, setJobDetail] = useState<
    (JobDetail & { queue: string }) | null
  >(null);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [detail, setDetail] = useState<DetailState | null>(null);
  const [refreshedAt, setRefreshedAt] = useState<number>(0);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const detailInFlight = useRef(false);

  const visible = useMemo(
    () => (filter ? rows.filter((r) => r.name.includes(filter)) : rows),
    [rows, filter],
  );
  const selIdx = Math.max(
    0,
    visible.findIndex((r) => r.name === selName),
  );
  const sel = visible[selIdx];

  // Selection is read through a ref inside refresh so the callback (and the
  // interval effect that depends on it) stays STABLE across navigation —
  // otherwise every keystroke restarts the timer and fires an extra snapshot.
  const selNameRef = useRef(selName);
  selNameRef.current = selName;

  const detailTarget = sel?.name ?? null;
  const detailTargetRef = useRef(detailTarget);
  detailTargetRef.current = detailTarget;

  const listH = Math.max(8, (stdout?.rows ?? 24) - 10);
  // failures own the leftover vertical space — they're the payload of the pane
  const failuresShown = Math.max(3, Math.min(20, listH - 11));

  const refresh = useCallback(async () => {
    try {
      const next = await admin.snapshot();
      setRows(next);
      setRefreshedAt(Date.now());
      setErr('');
      const first = next[0];
      if (first && !next.some((r) => r.name === selNameRef.current)) {
        setSelName(first.name);
      }
    } catch (e) {
      setErr(`refresh failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, [admin]);

  useEffect(() => {
    void refresh();
    timer.current = setInterval(() => void refresh(), REFRESH_MS);
    return () => {
      if (timer.current) clearInterval(timer.current);
    };
  }, [refresh]);

  useEffect(() => {
    // refreshedAt in the guard ties this fetch to the refresh tick, so the
    // detail pane stays live alongside the list. The fetch is debounced (nav
    // bursts would otherwise queue dozens of round-trips on one connection)
    // and results are applied iff the target is STILL current — a tick
    // re-running this effect must not discard an in-flight result, or slow
    // tunnels leave the pane permanently stale.
    if (!detailTarget || refreshedAt === 0) return;
    const target = detailTarget;
    const max = failuresShown;
    const t = setTimeout(() => {
      // never stack detail fetches — a slow tunnel + 2s ticks would otherwise
      // pile overlapping queries onto one connection and snowball latency
      if (detailInFlight.current) return;
      detailInFlight.current = true;
      void Promise.all([admin.schedulers(target), admin.details(target, max)])
        .then(([s, d]) => {
          if (detailTargetRef.current === target) {
            setDetail({ queue: target, sched: s, data: d });
          }
        })
        .catch((e: unknown) => {
          // keep last-good detail; just surface the failure
          if (detailTargetRef.current === target) {
            setErr(
              `detail fetch failed: ${e instanceof Error ? e.message : String(e)}`,
            );
          }
        })
        .finally(() => {
          detailInFlight.current = false;
        });
    }, 120);
    return () => clearTimeout(t);
  }, [admin, detailTarget, refreshedAt, failuresShown]);

  // changing queue resets failure selection / inspector
  useEffect(() => {
    if (!detailTarget) return;
    setFailSelId(null);
    setExpandedId(null);
    setJobDetail(null);
  }, [detailTarget]);

  const fails = detail && detail.queue === sel?.name ? detail.data.failed : [];
  const failIdx = Math.max(
    0,
    fails.findIndex((f) => f.id === failSelId),
  );
  const failSel = fails[failIdx];

  // fetch the inspector payload once per expanded job (failed jobs are static)
  useEffect(() => {
    if (!expandedId || !sel) return;
    if (jobDetail?.id === expandedId && jobDetail.queue === sel.name) return;
    const queue = sel.name;
    const id = expandedId;
    void admin
      .jobDetail(queue, id)
      .then((d) => setJobDetail({ ...d, queue }))
      .catch((e: unknown) =>
        setErr(
          `job inspect failed: ${e instanceof Error ? e.message : String(e)}`,
        ),
      );
  }, [admin, expandedId, sel, jobDetail]);

  // Action menu for the selected queue. Contextual: pause/resume swap.
  const actions = useMemo((): ReadonlyArray<{
    id: ActionId;
    confirmByName: boolean;
  }> => {
    if (!sel) return [];
    return [
      sel.paused
        ? { id: 'resume' as const, confirmByName: false }
        : { id: 'pause' as const, confirmByName: false },
      { id: 'retryFailed' as const, confirmByName: false },
      { id: 'cleanFailed' as const, confirmByName: false },
      { id: 'drain' as const, confirmByName: false },
      { id: 'obliterate' as const, confirmByName: true },
    ];
  }, [sel]);
  const safeActIdx = Math.min(actIdx, Math.max(0, actions.length - 1));

  // live counts shown next to action labels
  const actionCount = useCallback(
    (id: ActionId): number | null => {
      if (!sel) return null;
      if (id === 'retryFailed' || id === 'cleanFailed') return sel.failed;
      if (id === 'drain') return sel.wait + sel.delayed;
      return null;
    },
    [sel],
  );

  const runAction = useCallback(
    async (p: PendingAction) => {
      setBusy(true);
      setMsg('');
      try {
        if (p.action === 'pause') await admin.pause(p.queue);
        else if (p.action === 'resume') await admin.resume(p.queue);
        else if (p.action === 'drain') await admin.drain(p.queue);
        else if (p.action === 'cleanFailed') {
          const n = await admin.cleanFailed(p.queue);
          setMsg(`✓ cleaned ${n} failed jobs on ${p.queue}`);
        } else if (p.action === 'retryFailed') {
          const n = await admin.retryFailed(p.queue);
          setMsg(`✓ re-enqueued ${n} failed jobs on ${p.queue}`);
        } else if (p.action === 'retryJob' && p.jobId) {
          await admin.retryJob(p.queue, p.jobId);
          setMsg(`✓ re-enqueued #${p.jobId.slice(0, 8)} on ${p.queue}`);
        } else if (p.action === 'removeJob' && p.jobId) {
          await admin.removeJob(p.queue, p.jobId);
          setMsg(`✓ deleted #${p.jobId.slice(0, 8)} from ${p.queue}`);
        } else if (p.action === 'obliterate') await admin.obliterate(p.queue);
        if (
          p.action === 'pause' ||
          p.action === 'resume' ||
          p.action === 'drain' ||
          p.action === 'obliterate'
        )
          setMsg(`✓ ${p.action} → ${p.queue}`);
        if (p.jobId && p.jobId === expandedId) {
          setExpandedId(null);
          setJobDetail(null);
        }
        await refresh();
      } catch (e) {
        setErr(
          `${p.action} failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      } finally {
        setBusy(false);
        setPending(null);
        setTyped('');
      }
    },
    [admin, refresh, expandedId],
  );

  const cycleFocus = useCallback(
    (dir: 1 | -1) => {
      const order: Array<'list' | 'failures' | 'actions'> = [
        'list',
        'failures',
        'actions',
      ];
      setFocus((f) => {
        const next =
          order[(order.indexOf(f) + dir + order.length) % order.length] ??
          'list';
        if (next === 'failures' && fails.length === 0)
          return order[
            (order.indexOf(next) + dir + order.length) % order.length
          ] as 'list' | 'actions';
        return next;
      });
    },
    [fails.length],
  );

  useInput((input, key) => {
    if (busy) return;

    // ---- confirm overlay ----
    if (pending) {
      if (key.escape) {
        setPending(null);
        setTyped('');
        return;
      }
      if (pending.confirmByName) {
        if (key.return) {
          if (typed === pending.queue) void runAction(pending);
          else {
            setErr('name did not match — aborted');
            setPending(null);
            setTyped('');
          }
          return;
        }
        if (key.backspace || key.delete) setTyped((t) => t.slice(0, -1));
        else if (input && !key.ctrl && !key.meta) setTyped((t) => t + input);
        return;
      }
      if (input === 'y' || input === 'Y') void runAction(pending);
      else {
        setPending(null);
        setTyped('');
      }
      return;
    }

    // ---- filter entry (list pane) ----
    if (filterMode) {
      if (key.return || key.escape) {
        if (key.escape) setFilter('');
        setFilterMode(false);
        return;
      }
      if (key.backspace || key.delete) setFilter((f) => f.slice(0, -1));
      else if (input && !key.ctrl && !key.meta) setFilter((f) => f + input);
      return;
    }

    if (input === 'q') {
      void admin.close().finally(() => exit());
      return;
    }
    if (input === 'r') {
      void refresh();
      return;
    }
    if (key.tab) {
      cycleFocus(key.shift ? -1 : 1);
      return;
    }

    if (focus === 'actions') {
      if (key.leftArrow || input === 'h') {
        cycleFocus(-1);
        return;
      }
      if (key.escape) {
        setFocus('list');
        return;
      }
      if (key.downArrow || input === 'j')
        setActIdx(Math.min(safeActIdx + 1, Math.max(0, actions.length - 1)));
      if (key.upArrow || input === 'k') setActIdx(Math.max(safeActIdx - 1, 0));
      if (key.return) {
        const a = actions[safeActIdx];
        if (a && sel) {
          setPending({
            action: a.id,
            queue: sel.name,
            confirmByName: a.confirmByName,
          });
        }
      }
      return;
    }

    if (focus === 'failures') {
      if (key.leftArrow || input === 'h') {
        cycleFocus(-1);
        return;
      }
      if (key.escape) {
        setFocus('list');
        return;
      }
      if (key.rightArrow || input === 'l') {
        cycleFocus(1);
        return;
      }
      if (key.downArrow || input === 'j') {
        const next = fails[Math.min(failIdx + 1, fails.length - 1)];
        if (next) setFailSelId(next.id);
      }
      if (key.upArrow || input === 'k') {
        const prev = fails[Math.max(failIdx - 1, 0)];
        if (prev) setFailSelId(prev.id);
      }
      if (key.return && failSel) {
        setExpandedId((cur) => (cur === failSel.id ? null : failSel.id));
      }
      if (input === 't' && failSel && sel) {
        setPending({
          action: 'retryJob',
          queue: sel.name,
          jobId: failSel.id,
          confirmByName: false,
        });
      }
      if (input === 'x' && failSel && sel) {
        setPending({
          action: 'removeJob',
          queue: sel.name,
          jobId: failSel.id,
          confirmByName: false,
        });
      }
      return;
    }

    // ---- list pane focused ----
    if (key.downArrow || input === 'j') {
      const next = visible[Math.min(selIdx + 1, visible.length - 1)];
      if (next) setSelName(next.name);
    }
    if (key.upArrow || input === 'k') {
      const prev = visible[Math.max(selIdx - 1, 0)];
      if (prev) setSelName(prev.name);
    }
    if (input === 'g' && visible[0]) setSelName(visible[0].name);
    const last = visible[visible.length - 1];
    if (input === 'G' && last) setSelName(last.name);
    if (input === '/') setFilterMode(true);
    if (key.escape && filter) setFilter('');
    if ((key.rightArrow || input === 'l' || key.return) && sel) {
      cycleFocus(1);
      const first = fails[0];
      if (first && !fails.some((f) => f.id === failSelId))
        setFailSelId(first.id);
      setMsg('');
    }
  });

  const totals = useMemo(
    () =>
      rows.reduce(
        (t, r) => ({
          wait: t.wait + r.wait,
          active: t.active + r.active,
          failed: t.failed + r.failed,
          failedRecent: t.failedRecent + r.failedRecent,
          paused: t.paused + (r.paused ? 1 : 0),
        }),
        { wait: 0, active: 0, failed: 0, failedRecent: 0, paused: 0 },
      ),
    [rows],
  );

  const age = refreshedAt
    ? Math.round((Date.now() - refreshedAt) / 1000)
    : null;

  const d = detail && sel && detail.queue === sel.name ? detail : null;
  const workers = d?.data.workers;

  return (
    <Box flexDirection="column" paddingX={1}>
      {/* header */}
      <Box gap={2}>
        <Text bold inverse color={envColor()}>
          {` ${ENV.toUpperCase()} `}
        </Text>
        <Text bold>bullmq queues</Text>
        <Text dimColor>
          Σ wait {totals.wait} · active {totals.active} · failed 24h{' '}
          {totals.failedRecent} <Text dimColor>(all {totals.failed})</Text> ·
          paused {totals.paused}
        </Text>
        <Text dimColor>
          {age != null ? `refreshed ${age}s ago` : 'loading…'}
        </Text>
        {filter ? <Text color="cyan">filter: {filter}</Text> : null}
      </Box>

      <Box>
        {/* left: queue list */}
        {(() => {
          const maxStart = Math.max(0, visible.length - listH);
          const start = Math.min(
            maxStart,
            Math.max(0, selIdx - Math.floor(listH / 2)),
          );
          const end = Math.min(visible.length, start + listH);
          const window = visible.slice(start, end);
          const focused = focus === 'list';
          return (
            <Box
              flexDirection="column"
              borderStyle="round"
              borderColor={focused ? 'cyan' : undefined}
              borderDimColor={!focused}
              paddingX={1}
              width={52}
              flexShrink={0}
            >
              {start > 0 ? <Text dimColor>↑ {start} more</Text> : null}
              {visible.length === 0 ? (
                <Text dimColor>
                  {rows.length === 0 ? '(no bull queues found)' : '(no match)'}
                </Text>
              ) : (
                window.map((r, wi) => {
                  const i = start + wi;
                  const selected = i === selIdx;
                  // recency-gated: only RECENT failures make a row hot — a
                  // queue with ancient failures but quiet for weeks isn't red
                  const hot = r.failedRecent > 0 || r.wait > 0 || r.active > 0;
                  const badge =
                    r.failedRecent > 0
                      ? ` f:${r.failedRecent}`
                      : r.wait > 0
                        ? ` w:${r.wait}`
                        : '';
                  const oldBadge =
                    r.failedRecent === 0 && r.failed > 0
                      ? ` f:${r.failed}`
                      : '';
                  return (
                    <Text
                      key={r.name}
                      inverse={selected && focused}
                      wrap="truncate"
                    >
                      {selected ? '▶ ' : '  '}
                      <Text
                        color={r.paused ? 'yellow' : hot ? 'red' : undefined}
                      >
                        {r.name.slice(0, 34).padEnd(34)}
                      </Text>
                      <Text dimColor>
                        {' '}
                        {r.paused ? 'P' : ' '}
                        {r.schedulers > 0 ? 'S' : ' '}
                      </Text>
                      <Text color="red">{badge}</Text>
                      <Text dimColor>{oldBadge}</Text>
                    </Text>
                  );
                })
              )}
              {end < visible.length ? (
                <Text dimColor>↓ {visible.length - end} more</Text>
              ) : null}
            </Box>
          );
        })()}

        {/* right column: stats + failures (focusable) on top, actions below */}
        <Box flexDirection="column" flexGrow={1}>
          <Box
            flexDirection="column"
            borderStyle="round"
            borderColor={focus === 'failures' ? 'cyan' : undefined}
            borderDimColor={focus !== 'failures'}
            paddingX={2}
            flexGrow={1}
          >
            {sel ? (
              <>
                <Box marginTop={1}>
                  <Text bold wrap="truncate">
                    {sel.name}
                  </Text>
                </Box>
                <Box marginTop={1} flexDirection="column">
                  <Text>
                    wait{' '}
                    <Text color={sel.wait > 0 ? 'red' : undefined}>
                      {sel.wait}
                    </Text>
                    {'   '}active{' '}
                    <Text color={sel.active > 0 ? 'green' : undefined}>
                      {sel.active}
                    </Text>
                    {'   '}delayed {sel.delayed}
                    {'   '}workers{' '}
                    {workers == null ? (
                      <Text dimColor>…</Text>
                    ) : (
                      <Text
                        color={
                          workers === 0
                            ? sel.wait > 0 || sel.active > 0
                              ? 'red'
                              : 'yellow'
                            : 'green'
                        }
                      >
                        {workers}
                      </Text>
                    )}
                    {'   '}paused{' '}
                    <Text color={sel.paused ? 'yellow' : undefined}>
                      {sel.paused ? 'YES' : 'no'}
                    </Text>
                  </Text>
                  <Text>
                    failed 24h{' '}
                    <Text color={sel.failedRecent > 0 ? 'red' : undefined}>
                      {sel.failedRecent}
                    </Text>
                    <Text dimColor> · all {sel.failed}</Text>
                    {'   '}completed 24h {sel.completedRecent}
                    <Text dimColor> · all {sel.completed}</Text>
                    {d?.data.oldestWaitMs != null ? (
                      <Text dimColor>
                        {'   '}oldest wait {fmtDur(d.data.oldestWaitMs)}
                      </Text>
                    ) : null}
                  </Text>
                </Box>

                {d && d.sched.length > 0 ? (
                  <Box flexDirection="column" marginTop={1}>
                    {d.sched.slice(0, 2).map((s) => (
                      <Text key={s.key} dimColor wrap="truncate">
                        ⏱ {s.key}{' '}
                        {s.every
                          ? `every ${Number(s.every) / 1000}s`
                          : (s.pattern ?? '')}
                        {s.next ? ` · next ${fmtNext(s.next)}` : ''}
                      </Text>
                    ))}
                  </Box>
                ) : null}

                {d && d.data.active.length > 0 ? (
                  <Box flexDirection="column" marginTop={1}>
                    <Text dimColor>in flight</Text>
                    {d.data.active.map((j) => (
                      <Text key={j.id} wrap="truncate">
                        {'  '}
                        <Text color="cyan">#{j.id.slice(0, 8)}</Text>
                        {j.name && j.name !== sel.name ? ` ${j.name}` : ''}
                        {'  '}
                        <Text
                          color={(j.runtimeMs ?? 0) > 60_000 ? 'red' : 'green'}
                        >
                          {fmtDur(j.runtimeMs)}
                        </Text>
                        {(j.runtimeMs ?? 0) > 60_000 ? (
                          <Text color="red"> ⚠ stuck?</Text>
                        ) : null}
                      </Text>
                    ))}
                  </Box>
                ) : null}

                <Box flexDirection="column" marginTop={1}>
                  <Box gap={3}>
                    <Text bold dimColor={focus !== 'failures'}>
                      recent failures
                      {fails.length > 0 ? ` · ${fails.length}` : ''}
                    </Text>
                    {focus !== 'failures' && fails.length > 0 ? (
                      <Text dimColor>→ to inspect</Text>
                    ) : null}
                  </Box>
                  {fails.length === 0 ? (
                    <Text dimColor>{d ? '(none)' : '…'}</Text>
                  ) : (
                    fails.map((j) => {
                      const isSel = j.id === (failSel?.id ?? '');
                      const isExp = j.id === expandedId;
                      return (
                        <Box key={j.id} flexDirection="column">
                          <Text
                            inverse={isSel && focus === 'failures'}
                            wrap="truncate"
                          >
                            {isSel && focus === 'failures' ? '▶ ' : '  '}
                            <Text dimColor>
                              {(fmtDur(j.ageMs) || '?').padStart(4)}
                            </Text>
                            {'  '}
                            <Text color="red">#{j.id.slice(0, 8)}</Text>
                            {(j.attempts ?? 0) > 1 ? (
                              <Text dimColor> ·{j.attempts}×</Text>
                            ) : null}
                            {j.name && j.name !== sel.name ? ` ${j.name}` : ''}
                            {'  '}
                            {j.reason ?? ''}
                          </Text>
                          {isExp ? (
                            <Box
                              flexDirection="column"
                              marginLeft={4}
                              marginBottom={1}
                            >
                              {jobDetail?.id === j.id ? (
                                <>
                                  <Text dimColor>
                                    waited {fmtDur(jobDetail.waitedMs) || '—'} ·
                                    ran {fmtDur(jobDetail.ranMs) || '—'} ·
                                    attempts {jobDetail.attempts}
                                  </Text>
                                  <Text wrap="wrap">{jobDetail.reason}</Text>
                                  {jobDetail.data ? (
                                    <Text dimColor wrap="truncate-end">
                                      data {jobDetail.data.slice(0, 360)}
                                    </Text>
                                  ) : null}
                                  {jobDetail.stackLines.slice(1, 6).map((l) => (
                                    <Text key={l} dimColor wrap="truncate">
                                      {l.trim()}
                                    </Text>
                                  ))}
                                </>
                              ) : (
                                <Text dimColor>loading…</Text>
                              )}
                            </Box>
                          ) : null}
                        </Box>
                      );
                    })
                  )}
                </Box>
              </>
            ) : (
              <Text dimColor>no queue selected</Text>
            )}
          </Box>

          <Box
            flexDirection="column"
            borderStyle="round"
            borderColor={focus === 'actions' ? 'cyan' : undefined}
            borderDimColor={focus !== 'actions'}
            paddingX={2}
            flexShrink={0}
          >
            {pending ? (
              <Box flexDirection="column">
                <Text bold color="red">
                  CONFIRM · {ENV.toUpperCase()}
                </Text>
                <Text wrap="truncate">
                  {ACTION_NAME[pending.action]} →{' '}
                  <Text bold>
                    {pending.jobId
                      ? `#${pending.jobId.slice(0, 8)} on ${pending.queue}`
                      : pending.queue}
                  </Text>
                  {'   '}
                  <Text dimColor>{ACTION_DESC[pending.action]}</Text>
                </Text>
                {pending.confirmByName ? (
                  <Text>
                    <Text dimColor>retype the queue name (esc aborts): </Text>
                    <Text color="cyan">{typed}▏</Text>
                  </Text>
                ) : (
                  <Text dimColor>y confirms · anything else aborts</Text>
                )}
              </Box>
            ) : (
              <Box flexDirection="column">
                <Box gap={3}>
                  <Text bold dimColor={focus !== 'actions'}>
                    queue actions
                  </Text>
                  {focus !== 'actions' ? (
                    <Text dimColor>→→ to focus</Text>
                  ) : null}
                </Box>
                {actions.map((a, i) => {
                  const n = actionCount(a.id);
                  const isSel = i === safeActIdx;
                  return (
                    <Text
                      key={a.id}
                      inverse={isSel && focus === 'actions'}
                      dimColor={focus !== 'actions'}
                      color={a.id === 'obliterate' ? 'red' : undefined}
                      wrap="truncate"
                    >
                      {isSel && focus === 'actions' ? ' ▶ ' : '   '}
                      {ACTION_NAME[a.id]}
                      {n != null && n > 0 ? ` (${n})` : ''}
                      {isSel && focus === 'actions' ? (
                        <Text inverse={false} dimColor>
                          {'   '}
                          {ACTION_DESC[a.id]}
                        </Text>
                      ) : null}
                    </Text>
                  );
                })}
              </Box>
            )}
          </Box>
        </Box>
      </Box>

      {/* status + keys */}
      <Box flexDirection="column">
        {err ? <Text color="red">{err}</Text> : null}
        {msg ? <Text color="green">{msg}</Text> : null}
        {busy ? <Text color="yellow">working…</Text> : null}
        <Text dimColor wrap="truncate">
          <Text color="red">red</Text>=recent-failed/backlog/stuck ·{' '}
          <Text color="yellow">yellow</Text>=paused ·{' '}
          <Text color="green">green</Text>=healthy · P/S=paused/scheduled ·{' '}
          <Text color="red">f:n</Text>=failed-24h <Text dimColor>f:n</Text>
          =older
        </Text>
        <Text dimColor>
          {pending
            ? pending.confirmByName
              ? 'type the queue name · ↵ confirm · esc abort'
              : 'y confirm · esc/other abort'
            : focus === 'actions'
              ? '↑↓ choose · ↵ run · ←/tab failures · esc list · q quit'
              : focus === 'failures'
                ? '↑↓ job · ↵ inspect · t retry · x delete · →/tab actions · ←/esc list · q quit'
                : '↑↓ queue · →/↵/tab failures · / filter · r refresh · q quit'}
        </Text>
      </Box>
    </Box>
  );
}

const admin = new QueueAdmin(connectionFromEnv());
render(<App admin={admin} />);
