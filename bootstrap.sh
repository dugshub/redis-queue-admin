#!/usr/bin/env bash
#
# bootstrap.sh — install/verify everything redis-queue-admin needs, no sudo.
#
#   - redis-cli                 (brew, if available)
#   - session-manager-plugin    (extracted to ~/.local/bin — no sudo)
#   - bun                       (needed for the TUI and `clear`; warns if missing)
#   - AWS creds                 (verifies every env you've configured)
#
# Safe to re-run. Prints a ✓/✗ summary. (Not needed for the `local` env,
# which only talks to a local redis.)
#
set -uo pipefail

CONFIG_DIR="${RQA_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/redis-queue-admin}"
LOCALBIN="$HOME/.local/bin"
mkdir -p "$LOCALBIN"
export PATH="$LOCALBIN:$PATH"

ok=0; warn=0; fail=0
say()  { printf '  %s  %s\n' "$1" "$2"; }
good() { say $'\033[32m✓\033[0m' "$1"; ok=$((ok+1)); }
note() { say $'\033[33m!\033[0m' "$1"; warn=$((warn+1)); }
bad()  { say $'\033[31m✗\033[0m' "$1"; fail=$((fail+1)); }

echo "redis-queue-admin — bootstrap"
echo "============================="

# 1. redis-cli ---------------------------------------------------------------
if command -v redis-cli >/dev/null 2>&1; then
  good "redis-cli present ($(command -v redis-cli))"
elif command -v brew >/dev/null 2>&1; then
  echo "  … installing redis (for redis-cli) via brew"
  if brew install redis >/dev/null 2>&1; then good "redis-cli installed"; else bad "brew install redis failed — install redis-cli manually"; fi
else
  bad "redis-cli missing — install it (e.g. apt install redis-tools / brew install redis)"
fi

# 2. session-manager-plugin (no sudo: extract the signed bundle) -------------
if command -v session-manager-plugin >/dev/null 2>&1; then
  good "session-manager-plugin present ($(session-manager-plugin --version 2>/dev/null || echo ok))"
else
  echo "  … fetching session-manager-plugin into $LOCALBIN (no sudo)"
  case "$(uname -s)/$(uname -m)" in
    Darwin/arm64)  SMP_ARCH="mac_arm64" ;;
    Darwin/*)      SMP_ARCH="mac" ;;
    Linux/aarch64) SMP_ARCH="linux_arm64" ;;
    Linux/*)       SMP_ARCH="linux_64bit" ;;
    *)             SMP_ARCH="" ;;
  esac
  tmp="$(mktemp -d)"
  if [[ -n "$SMP_ARCH" ]] \
     && curl -fsSL "https://s3.amazonaws.com/session-manager-downloads/plugin/latest/${SMP_ARCH}/sessionmanager-bundle.zip" -o "$tmp/smp.zip" \
     && unzip -oq "$tmp/smp.zip" -d "$tmp" \
     && cp "$tmp/sessionmanager-bundle/bin/session-manager-plugin" "$LOCALBIN/" \
     && chmod +x "$LOCALBIN/session-manager-plugin"; then
    good "session-manager-plugin installed → $LOCALBIN ($("$LOCALBIN/session-manager-plugin" --version 2>/dev/null))"
    note "ensure ~/.local/bin is on your PATH (export PATH=\"\$HOME/.local/bin:\$PATH\")"
  else
    bad "failed to install session-manager-plugin — see the AWS Session Manager plugin docs"
  fi
  rm -rf "$tmp"
fi

# 3. bun ----------------------------------------------------------------------
if command -v bun >/dev/null 2>&1; then
  good "bun present ($(bun --version 2>/dev/null))"
  if [[ -d "$(dirname "${BASH_SOURCE[0]}")/node_modules/ink" ]]; then
    good "TUI deps installed"
  else
    echo "  … installing TUI deps (bun install)"
    if (cd "$(dirname "${BASH_SOURCE[0]}")" && bun install >/dev/null 2>&1); then
      good "TUI deps installed"
    else
      note "bun install failed — run it manually before using the TUI"
    fi
  fi
else
  note "bun not found (https://bun.sh) — needed for the TUI and \`clear\`; reads work without it"
fi

# 4. AWS creds for each configured environment --------------------------------
if command -v aws >/dev/null 2>&1; then
  shopt -s nullglob
  envs=("$CONFIG_DIR"/*.env)
  if [[ ${#envs[@]} -eq 0 ]]; then
    note "no environments configured yet — cp examples/prod.env.example $CONFIG_DIR/<env>.env"
  else
    for f in "${envs[@]}"; do
      envname="$(basename "$f" .env)"
      profile="$(bash -c "source '$f' 2>/dev/null && echo \${RQA_AWS_PROFILE:-}")"
      region="$(bash -c "source '$f' 2>/dev/null && echo \${RQA_REGION:-us-east-1}")"
      if [[ -z "$profile" ]]; then
        bad "$envname: RQA_AWS_PROFILE not set in $f"
      elif aws sts get-caller-identity --profile "$profile" --region "$region" >/dev/null 2>&1; then
        good "AWS creds valid for '$envname' (profile $profile)"
      else
        note "'$envname' creds not valid — run:  aws sso login --profile $profile"
      fi
    done
  fi
else
  bad "aws CLI not found — install it (only needed for remote envs)"
fi

echo "============================="
printf 'ok=%d  warn=%d  fail=%d\n' "$ok" "$warn" "$fail"
if [[ $fail -eq 0 ]]; then
  echo "Ready. Try:  ./redis-queue-admin.sh check          (local)"
  echo "             ./redis-queue-admin.sh <env> tui      (remote)"
else
  echo "Resolve the ✗ items above, then re-run this bootstrap."
  exit 1
fi
