#!/usr/bin/env bash
# Links the host packages this plugin imports into ./node_modules, pointing at
# the same physical directories the DSH checkout loads, so the plugin shares
# the host's module instances (LlmAdapter, LlmError) when loaded through a
# --patch overlay by absolute path. A profile install (`dsh plugin add`)
# resolves these as peers and does not need it.
set -euo pipefail
if [[ -z "${DSH_ROOT:-}" ]]; then
  for cand in "$(dirname "$0")/../../app" "$(dirname "$0")/../../upstream" "$(dirname "$0")/../../deepseek-harness"; do
    if [[ -d "$cand/packages" ]]; then
      DSH_ROOT="$(cd "$cand" && pwd)"
      break
    fi
  done
fi
: "${DSH_ROOT:?DSH_ROOT not found (checked ../app, ../upstream, ../deepseek-harness)}"
DSH_ROOT="$(cd "$DSH_ROOT" && pwd)"
cd "$(dirname "$0")/.."
mode="${1:---link}"
case "$mode" in
  --check|--missing|--link) ;;
  *) echo "usage: link-dsh.sh [--check|--missing|--link]" >&2; exit 2 ;;
esac
ensure_link() {
  local source="$1" dest="$2"
  [[ -d "$source" ]] || { echo "Missing host package: $source" >&2; return 1; }
  if [[ "$source" -ef "$dest" ]]; then return 0; fi
  if [[ "$mode" == --check || ( "$mode" == --missing && ( -e "$dest" || -L "$dest" ) ) ]]; then
    echo "Missing or mismatched link: $dest -> $source" >&2
    return 1
  fi
  if [[ -e "$dest" && ! -L "$dest" ]]; then
    echo "Refusing to replace installed package: $dest" >&2
    return 1
  fi
  mkdir -p "$(dirname "$dest")"
  ln -sfn "$source" "$dest"
}
link() { ensure_link "$DSH_ROOT/$2" "node_modules/@deepseek-ai/$1"; echo "@deepseek-ai/$1 -> $DSH_ROOT/$2"; }
link cordis vendor/cordis
link cordis-plugin-loader vendor/loader
link schemastery vendor/schemastery
link dsh-brand packages/util/brand
link dsh-llm packages/llm/llm
link dsh-session packages/core/session
# DSH >=0.2.3-alpha.3 splits the session service out of dsh-session.
if [[ -d "$DSH_ROOT/packages/core/session-store" ]]; then
  link dsh-session-store packages/core/session-store
fi
link dsh-tools packages/core/tools
link dsh-tool-subagent packages/subagent/tool-subagent
link dsh-client-ui-primitives packages/client/ui-primitives

react_pkg="$(ls -d "$DSH_ROOT"/node_modules/.pnpm/react@*/node_modules/react 2>/dev/null | tail -1 || true)"
react_types="$(ls -d "$DSH_ROOT"/node_modules/.pnpm/@types+react@*/node_modules/@types/react 2>/dev/null | tail -1 || true)"
csstype_pkg="$(ls -d "$DSH_ROOT"/node_modules/.pnpm/csstype@*/node_modules/csstype 2>/dev/null | tail -1 || true)"
if [[ -n "$react_pkg" ]]; then
  ensure_link "$react_pkg" node_modules/react
fi
if [[ -n "$react_types" ]]; then
  ensure_link "$react_types" node_modules/@types/react
fi
if [[ -n "$csstype_pkg" ]]; then
  ensure_link "$csstype_pkg" node_modules/csstype
fi
