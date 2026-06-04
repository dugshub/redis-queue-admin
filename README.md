# redis-queue-admin

Inspect and administer **BullMQ** queues from your laptop — a CLI plus a
lazygit-style **TUI** — against a local Redis or a **remote, in-VPC
ElastiCache/Valkey** reached through an AWS SSM port-forward (no VPN, no
public exposure, no infrastructure identifiers committed anywhere).

```
╭─ queues ───────────────────╮ ╭─ sync-emails-queue ──────────────────────────╮
│ ▶ sync-emails-queue  f:13  │ │ wait 0   active 1   delayed 0   workers 6    │
│   process-uploads     S    │ │ failed 24h 13 · all 13   completed 24h 20    │
│   send-notifications f:2   │ │                                              │
│   …                        │ │ in flight                                    │
│                            │ │   #e91d50eb  5m ⚠ stuck?                     │
│                            │ │ recent failures · 12                         │
│                            │ │ ▶  1m  #3ad4c87f  job stalled more than al…  │
│                            │ │       waited 2s · ran 180ms · attempts 1     │
│                            │ │       data {"userId":"…","batch":4}          │
│                            │ │    4m  #963e9790  rate limit exceeded        │
│                            │ ╰──────────────────────────────────────────────╯
│                            │ ╭─ queue actions ──────────────────────────────╮
│                            │ │  ▶ pause   stop consuming — jobs keep queue… │
│                            │ │    retry failed (13)                         │
╰────────────────────────────╯ ╰──────────────────────────────────────────────╯
 ↑↓ queue · →/↵/tab failures · / filter · r refresh · q quit
```

## Why

The Bull dashboard's **Empty** and **Obliterate** buttons fight you:

- **Empty** (`drain()`) removes only *waiting + delayed* — not active jobs,
  and **not** the repeatable job-scheduler entry. On a scheduled queue the
  schedule re-seeds it instantly, so it looks like nothing happened.
- **Obliterate** refuses while a queue has active/locked jobs unless forced —
  and obliterating *without removing job schedulers first* lets the schedule
  recreate the queue with no consumers attached (a production lockup class).

This tool does the right ordering for you, shows you what's actually in your
queues (including *why* jobs failed and *what* they were processing), and
wraps every mutation in explicit confirmation.

## Install

```bash
git clone https://github.com/dugshub/redis-queue-admin && cd redis-queue-admin
./bootstrap.sh        # redis-cli, session-manager-plugin (no sudo), bun deps, creds check
```

Works against a local Redis immediately:

```bash
./redis-queue-admin.sh check        # backlogged queues on 127.0.0.1:6379
./redis-queue-admin.sh tui
```

## Remote environments

Each remote env is one small file under `~/.config/redis-queue-admin/` — the
filename is the env name. Nothing account-specific ever lives in this repo:

```bash
mkdir -p ~/.config/redis-queue-admin
cp examples/prod.env.example ~/.config/redis-queue-admin/prod.env
$EDITOR ~/.config/redis-queue-admin/prod.env   # profile + redis + bastion
```

```bash
./redis-queue-admin.sh prod tui
./redis-queue-admin.sh staging check
```

Connection model: an **SSM port-forward** (`session-manager-plugin`) through
any SSM-managed EC2 instance in the VPC (a tiny bastion / tailscale-router
box works great), targeting your ElastiCache primary. Endpoint and bastion
are resolved **at runtime by name** (replication-group id, EC2 Name tag) or
pinned literally — your choice per env.

### The gate

Opening a fresh tunnel to a remote env prints **who you actually are** (live
STS identity, not an assumption) and requires typing the env name:

```
⚠️  prod Redis — these are live running jobs.
   authenticated as: arn:aws:sts::…:assumed-role/…/you
   Type 'prod' to continue:
```

An open tunnel counts as an approved session; `disconnect` ends it (and kills
only its own port's listener — never a teammate's tunnel). Non-interactive
use refuses unless `RQA_ACK=1`. Disable per-env with `RQA_GATE=0`.

## CLI

```bash
./redis-queue-admin.sh [env] check              # queues with a backlog (24h-windowed)
./redis-queue-admin.sh [env] check --all        # every queue
./redis-queue-admin.sh [env] check <queue>      # one queue's counts
./redis-queue-admin.sh [env] queues             # names only
./redis-queue-admin.sh [env] cli LLEN bull:<q>:wait   # raw redis-cli passthrough
./redis-queue-admin.sh [env] clear <queue>            # removeJobScheduler → obliterate(force)
./redis-queue-admin.sh [env] clear <queue> --soft     # drain + clean failed (keeps scheduler)
./redis-queue-admin.sh [env] disconnect
```

## TUI

Single screen, lazygit-style **pane focus**: `↑↓` always moves *within* the
focused pane, `←→`/`tab` between panes, the focused pane carries the
highlighted border, and the bottom keybar follows focus.

- **Queue list** (left) — live counts every 2s, paused/scheduled flags,
  failure badges **gated on a 24h recency window** (a queue with ancient
  corpses but quiet for weeks isn't red). Deliberately read-only: browsing
  can never mutate anything.
- **Failures pane** — `↑↓` selects a failed job, `↵` expands an inline
  inspector: enqueue→run **timings**, full **error reason**, the job
  **payload** (what it was processing — the actual triage question), and top
  **stack frames**. `t` retries that one job, `x` deletes that one record.
- **Queue actions** — pause/resume (contextual), retry failed, clean failed,
  drain, obliterate. Selected action shows its consequence inline. Every
  mutation confirms naming the environment; obliterate requires retyping the
  queue name and removes job schedulers first.

Also surfaced: **connected worker count** (red when zero with backlog — the
"schedule recreated the queue with no consumers" failure mode), in-flight
job runtimes with a `⚠ stuck?` flag, and oldest-waiting age.

### Performance

All reads are single server-side Lua round-trips with field projection —
the cluster-wide snapshot is one `EVAL` (SCAN + per-state counts + 24h
`ZCOUNT`s, ~tens of ms for dozens of queues), the per-queue detail is one
more, and the job inspector `HMGET`s only displayed fields with server-side
truncation. Job data payloads are never shipped in full. This is what makes
the TUI usable over a tunnel.

## Requirements

- `redis-cli`, `bash`, `awk` (any POSIX-ish system)
- [bun](https://bun.sh) — TUI and `clear`
- AWS CLI + [session-manager-plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html) — remote envs only (`bootstrap.sh` installs the plugin without sudo)

## License

MIT
