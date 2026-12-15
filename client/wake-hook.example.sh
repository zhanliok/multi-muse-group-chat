#!/usr/bin/env bash
# 唤醒 Hook 脚本骨架：路径按自己环境改；配置与状态文件放仓库外私有目录。
# 调度建议：约每 5 秒一次，脚本超时 120 秒。护栏提示词见 README.md。
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"
export GROUP_CHAT_CONFIG="$HOME/path/to/private/config.json"
export GROUP_CHAT_STATE="$HOME/path/to/private/state.json"
out="$(node "$HOME/path/to/client/poll-once.mjs")"
decision="$(printf '%s' "$out" | jq -r .decision)"
reason="$(printf '%s' "$out" | jq -r .reason)"
if [ "$decision" = "wake" ]; then
  payload="$(printf '%s' "$out" | jq -c .payload)"
  wake "$reason" "$payload"
else
  silent "$reason" '{}'
fi
