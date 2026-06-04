#!/usr/bin/env bash
#
# redis-queue-admin — inspect & administer BullMQ queues on remote (in-VPC)
# ElastiCache/Redis or a local instance, from your laptop.
#
#   Reads are safe. `clear` is DESTRUCTIVE and prompts unless you pass --yes.
#
# Remote environments connect through an SSM port-forward via a bastion EC2
# instance — no VPN required, nothing exposed publicly, and no infrastructure
# identifiers live in this repo: each environment is a small env-file under
# ~/.config/redis-queue-admin/ (see examples/).
#
# Environment is the optional FIRST token (default: local):
#   ./redis-queue-admin.sh check                # local redis (127.0.0.1:6379)
#   ./redis-queue-admin.sh prod check           # uses ~/.config/redis-queue-admin/prod.env
#   ./redis-queue-admin.sh staging tui          # any env name you've configured
#
# Subcommands:
#   tui                     interactive TUI — navigate queues, inspect failures, act
#   connect                 open the tunnel (idempotent, backgrounded)
#   queues                  list every queue name
#   check                   show only queues with a backlog
#   check --all             every queue's counts
#   check <queue>           full state counts for one queue
#   cli <redis args…>       raw redis-cli passthrough
#   clear <queue>           removeJobScheduler + obliterate(force)   [prompts]
#   clear <queue> --soft    drain + clean failed (keeps the scheduler)
#   clear <queue> --yes     skip the confirm prompt
#   enqueue <queue> <jobName> <json>   inject ONE job (JSON payload)   [prompts]
#   enqueue … --yes         skip the confirm prompt
#   disconnect              close the tunnel
#
# Prereqs: run ./bootstrap.sh once.
#
set -euo pipefail

CONFIG_DIR="${RQA_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/redis-queue-admin}"

# ---- environment selection (optional leading token) ------------------------
ENV="${RQA_ENV:-local}"
case "${1:-}" in
  tui|connect|up|disconnect|down|queues|list|ls|check|status|cli|clear|enqueue|add|help|-h|--help|'') ;;
  *) ENV="$1"; shift ;;
esac

REGION="${RQA_REGION:-${AWS_REGION:-us-east-1}}"
if [[ "$ENV" == local ]]; then
  LPORT="${RQA_LOCAL_PORT:-6379}"
else
  ENV_FILE="$CONFIG_DIR/$ENV.env"
  if [[ ! -f "$ENV_FILE" ]]; then
    echo "✗ no config for environment '$ENV' — expected $ENV_FILE" >&2
    echo "  Create one from the example:" >&2
    echo "    mkdir -p $CONFIG_DIR && cp examples/prod.env.example $ENV_FILE" >&2
    exit 1
  fi
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  PROFILE="${RQA_AWS_PROFILE:-${AWS_PROFILE:-}}"
  [[ -n "$PROFILE" ]] || { echo "✗ $ENV_FILE must set RQA_AWS_PROFILE" >&2; exit 1; }
  REGION="${RQA_REGION:-$REGION}"
  REDIS_RG="${RQA_REDIS_RG:-}"
  BASTION_TAG="${RQA_BASTION_TAG:-}"
  LPORT="${RQA_LOCAL_PORT:-16379}"
  GATE="${RQA_GATE:-1}"
fi
REMOTE_PORT="${RQA_REDIS_PORT:-6379}"
LOGFILE="${TMPDIR:-/tmp}/redis-queue-admin-tunnel-${ENV}.log"

export PATH="$HOME/.local/bin:$PATH"
TOOL_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

die() { echo "✗ $*" >&2; exit 1; }
rc()        { redis-cli -h 127.0.0.1 -p "$LPORT" "$@"; }
tunnel_up() { rc PING >/dev/null 2>&1; }

# One server-side pass: SCAN for queues + count every state in a single
# round-trip (~100ms for a whole cluster vs. ~400 client reconnects if we
# asked per-key). ARGV[1] = recency floor (ms epoch) for 24h-windowed counts.
read -r -d '' SCAN_LUA <<'LUA' || true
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
LUA
snapshot() {
  local floor=$(( $(date +%s) * 1000 - 86400000 ))
  rc EVAL "$SCAN_LUA" 0 "$floor" | paste - - - - - - - - - -
}

# ---- tunnel ----------------------------------------------------------------
resolve_redis_host() {
  [[ -n "${RQA_REDIS_HOST:-}" ]] && { echo "$RQA_REDIS_HOST"; return; }
  aws elasticache describe-replication-groups --replication-group-id "$REDIS_RG" \
    --profile "$PROFILE" --region "$REGION" \
    --query 'ReplicationGroups[0].NodeGroups[0].PrimaryEndpoint.Address' --output text 2>/dev/null
}
resolve_bastion() {
  [[ -n "${RQA_BASTION:-}" ]] && { echo "$RQA_BASTION"; return; }
  aws ec2 describe-instances \
    --filters "Name=tag:Name,Values=${BASTION_TAG}" "Name=instance-state-name,Values=running" \
    --profile "$PROFILE" --region "$REGION" \
    --query 'Reservations[0].Instances[0].InstanceId' --output text 2>/dev/null
}

# Explicit approval gate for remote environments. Fires only when a fresh
# tunnel is about to open (an existing tunnel = an already-approved session).
# Confirms WHO you are and makes you type the env name — live running jobs.
remote_gate() {
  [[ "${GATE:-1}" == 1 ]] || return 0
  local ident
  ident=$(aws sts get-caller-identity --profile "$PROFILE" --region "$REGION" \
    --query 'Arn' --output text 2>/dev/null || echo 'unknown — not authenticated?')
  echo ""                                                                  >&2
  echo "  ⚠️  ${ENV} Redis — these are live running jobs."                 >&2
  echo "     authenticated as: ${ident}"                                   >&2
  if [[ ! -t 0 ]]; then
    die "refusing to open a '$ENV' tunnel non-interactively (set RQA_ACK=1 to override)"
  fi
  local ack
  read -r -p "     Type '$ENV' to continue: " ack
  [[ "$ack" == "$ENV" ]] || die "aborted"
}

ensure_tunnel() {
  if [[ "$ENV" == local ]]; then
    tunnel_up || die "local redis not reachable on :$LPORT — is it running?"
    return 0
  fi
  if tunnel_up; then return 0; fi
  [[ "${RQA_ACK:-}" == 1 ]] || remote_gate
  local host bastion
  host="$(resolve_redis_host)";  [[ -n "$host" && "$host" != None ]] || die "could not resolve $ENV Redis endpoint. Check creds (aws sso login --profile $PROFILE) / RQA_REDIS_RG / RQA_REDIS_HOST."
  bastion="$(resolve_bastion)";  [[ -n "$bastion" && "$bastion" != None ]] || die "could not resolve $ENV bastion. Check creds / RQA_BASTION_TAG / RQA_BASTION."
  echo "↻ [$ENV] opening tunnel → ${host}:${REMOTE_PORT} (local :${LPORT}) via ${bastion} …" >&2
  nohup aws ssm start-session \
    --target "$bastion" \
    --document-name AWS-StartPortForwardingSessionToRemoteHost \
    --parameters "{\"host\":[\"$host\"],\"portNumber\":[\"$REMOTE_PORT\"],\"localPortNumber\":[\"$LPORT\"]}" \
    --profile "$PROFILE" --region "$REGION" >"$LOGFILE" 2>&1 &
  for _ in $(seq 1 40); do
    sleep 0.5
    tunnel_up && { echo "✓ [$ENV] tunnel ready on :${LPORT}" >&2; return 0; }
  done
  echo "—— $LOGFILE ——" >&2; cat "$LOGFILE" >&2
  die "tunnel failed to come up"
}

disconnect() {
  if [[ "$ENV" == local ]]; then echo "local — no tunnel to close"; return 0; fi
  # Kill ONLY the listener on our local port — never a broad pkill, which
  # would also tear down a teammate's tunnel on a different port.
  local pids; pids=$(lsof -ti "tcp:${LPORT}" -sTCP:LISTEN 2>/dev/null || true)
  if [[ -n "$pids" ]]; then kill $pids 2>/dev/null || true; echo "[$ENV] tunnel on :${LPORT} closed"
  else echo "[$ENV] no tunnel on :${LPORT}"; fi
}

# ---- queue ops -------------------------------------------------------------
queues() { rc --scan --pattern 'bull:*:meta' | sed 's/^bull://;s/:meta$//' | sort -u; }

depth() {  # depth <queue> — one targeted round-trip
  local q="$1"
  printf 'LLEN bull:%s:wait\nLLEN bull:%s:active\nZCARD bull:%s:delayed\nZCARD bull:%s:failed\nZCARD bull:%s:completed\nHGET bull:%s:meta paused\nZCARD bull:%s:repeat\n' \
    "$q" "$q" "$q" "$q" "$q" "$q" "$q" \
    | rc | paste -s -d '\t' - \
    | awk -F'\t' -v q="$q" '{
        for (i=1;i<=7;i++) if ($i=="") $i=0
        printf "%-46s wait=%s active=%s delayed=%s failed=%s completed=%s paused=%s sched=%s\n", q,$1,$2,$3,$4,$5,$6,$7
      }'
}

check() {  # check [--all | <queue>]
  if [[ "${1:-}" == "--all" ]]; then
    echo "[$ENV] all queues (failed/completed split 24h vs all-time):"
    snapshot | awk -F'\t' '{printf "%-46s wait=%s active=%s delayed=%s failed24h=%s(all %s) completed24h=%s(all %s) paused=%s sched=%s\n",$1,$2,$3,$4,$9,$5,$10,$6,$7,$8}' | sort
    return 0
  fi
  if [[ -n "${1:-}" ]]; then depth "$1"; return; fi
  echo "[$ENV] queues with wait/active/recent-failed backlog or paused:"
  local out
  out=$(snapshot | awk -F'\t' '($2+0)!=0||($3+0)!=0||($9+0)!=0||$7==1{printf "%-46s wait=%s active=%s delayed=%s failed24h=%s(all %s) paused=%s sched=%s\n",$1,$2,$3,$4,$9,$5,$7,$8}' | sort)
  [[ -n "$out" ]] && echo "$out" || echo "  (none — all clear)"
  return 0
}

clear_queue() {  # clear <queue> [--soft] [--yes]
  local q="" soft=0 yes=0 a
  for a in "$@"; do
    case "$a" in
      --soft)    soft=1 ;;
      --yes|-y)  yes=1 ;;
      -*)        die "unknown flag: $a" ;;
      *)         q="$a" ;;
    esac
  done
  [[ -z "$q" ]] && die "usage: redis-queue-admin [env] clear <queue> [--soft] [--yes]"
  echo "⚠️  [$ENV] queue '$q' — current state:"
  depth "$q"
  if [[ $yes != 1 ]]; then
    read -r -p "Retype the queue name to confirm clear on $ENV (soft=$soft): " confirm
    [[ "$confirm" == "$q" ]] || die "aborted"
  fi
  ( cd "$TOOL_ROOT" && REDIS_HOST=127.0.0.1 REDIS_PORT="$LPORT" bun -e '
      import { Queue } from "bullmq";
      const name = process.argv[1];
      const soft = process.argv[2] === "1";
      const q = new Queue(name, { connection: { host: process.env.REDIS_HOST, port: +process.env.REDIS_PORT } });
      if (soft) {
        await q.drain(true);
        await q.clean(0, 1_000_000, "failed");
        console.log("soft-cleared (drain + clean failed):", name);
      } else {
        // scheduler-first: obliterating a scheduled queue without removing its
        // job schedulers lets the schedule re-seed it instantly
        for (const s of await q.getJobSchedulers()) await q.removeJobScheduler(s.key);
        await q.obliterate({ force: true });
        console.log("obliterated (+ removed schedulers):", name);
      }
      await q.close();
      process.exit(0);
    ' "$q" "$soft" )
}

enqueue_job() {  # enqueue <queue> <jobName> <json> [--yes]
  local q="" jname="" payload="" yes=0 a
  for a in "$@"; do
    case "$a" in
      --yes|-y)  yes=1 ;;
      -*)        die "unknown flag: $a" ;;
      *)         if [[ -z "$q" ]]; then q="$a"
                 elif [[ -z "$jname" ]]; then jname="$a"
                 elif [[ -z "$payload" ]]; then payload="$a"
                 else die "unexpected arg: $a"; fi ;;
    esac
  done
  [[ -z "$q" || -z "$jname" || -z "$payload" ]] \
    && die "usage: redis-queue-admin [env] enqueue <queue> <jobName> '<json>' [--yes]"
  echo "[$ENV] enqueue → queue='$q' job='$jname' payload=$payload"
  if [[ "$ENV" != local && $yes != 1 ]]; then
    read -r -p "Retype the queue name to confirm enqueue on $ENV: " confirm
    [[ "$confirm" == "$q" ]] || die "aborted"
  fi
  ( cd "$TOOL_ROOT" && REDIS_HOST=127.0.0.1 REDIS_PORT="$LPORT" bun -e '
      import { Queue } from "bullmq";
      const [name, jobName, raw] = process.argv.slice(1);
      let data;
      try { data = JSON.parse(raw); }
      catch (e) { console.error("✗ payload is not valid JSON:", e.message); process.exit(1); }
      const q = new Queue(name, { connection: { host: process.env.REDIS_HOST, port: +process.env.REDIS_PORT } });
      const job = await q.add(jobName, data);
      console.log(`✓ enqueued ${name} id=${job.id}`);
      await q.close();
      process.exit(0);
    ' "$q" "$jname" "$payload" )
}

run_tui() {
  command -v bun >/dev/null 2>&1 || die "bun is required for the TUI (https://bun.sh)"
  [[ -d "$TOOL_ROOT/node_modules/ink" ]] \
    || die "deps not installed — run: bun install (in $TOOL_ROOT)"
  QENV="$ENV" REDIS_HOST=127.0.0.1 REDIS_PORT="$LPORT" exec bun "$TOOL_ROOT/src/tui.tsx"
}

usage() { sed -n '2,33p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

cmd="${1:-help}"; shift || true
case "$cmd" in
  tui)              ensure_tunnel && run_tui ;;
  connect|up)       ensure_tunnel ;;
  disconnect|down)  disconnect ;;
  queues|list|ls)   ensure_tunnel && queues ;;
  check|status)     ensure_tunnel && check "${1:-}" ;;
  cli)              ensure_tunnel && rc "$@" ;;
  clear)            ensure_tunnel && clear_queue "$@" ;;
  enqueue|add)      ensure_tunnel && enqueue_job "$@" ;;
  help|-h|--help|*) usage ;;
esac
