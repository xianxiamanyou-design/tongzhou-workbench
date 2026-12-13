#!/bin/zsh

# 双击启动本机协作台；只使用项目内既有依赖和数据，不安装或修改系统配置。
umask 077
boot_log="${TMPDIR:-/tmp}/relay-launcher-entry.log"
printf '%s script-entry\n' "$(/bin/date '+%Y-%m-%d %H:%M:%S')" >> "$boot_log" 2>/dev/null
setopt NO_BG_NICE
project_dir="${0:A:h}"
# Before validation, diagnostics stay in the current user's temporary directory.
diagnostic_log="$boot_log"
log_status() {
  printf '%s %s\n' "$(/bin/date '+%Y-%m-%d %H:%M:%S')" "$1" >> "$diagnostic_log"
}
pause_before_close() {
  echo "启动记录保存在：$diagnostic_log"
  if [[ -t 0 ]]; then
    read -r '?按回车关闭窗口。' </dev/tty
  else
    echo "终端输入不可用，窗口将在 20 秒后关闭。"
    sleep 20
  fi
}
log_status "script-opened"
trap 'log_status "script-exit status=$?"' EXIT
if ! cd -- "$project_dir"; then
  printf '%s project-access-failed\n' "$(/bin/date '+%Y-%m-%d %H:%M:%S')" >> "$boot_log" 2>/dev/null
  echo "无法进入项目目录：$project_dir"
  echo "请检查终端是否有权访问“文稿”文件夹。"
  pause_before_close
  exit 1
fi
url="http://127.0.0.1:4317"

launch_browser() {
  if ! open "$url/" >/dev/null 2>&1; then
    log_status "browser-open-failed"
    echo "无法自动打开浏览器，请手动访问 $url/"
    return 1
  fi
  log_status "browser-open-requested"
}

# Finder 双击运行 .command 时不一定加载交互式 shell 的 PATH 设置。
# 只在默认 PATH 找不到运行环境时，补入本机已有的安装目录。
if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  for runtime_dir in "$HOME/.local/bin" /opt/homebrew/bin /usr/local/bin; do
    if [[ -x "$runtime_dir/node" && -x "$runtime_dir/npm" ]]; then
      export PATH="$runtime_dir:$PATH"
      break
    fi
  done
fi

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  log_status "runtime-missing"
  echo "找不到 Node.js / npm。已检查现有 PATH、~/.local/bin、/opt/homebrew/bin 和 /usr/local/bin。"
  echo "请先按 README 的首次安装说明准备环境；不需要重复创建账号。"
  pause_before_close
  exit 1
fi

resolver="$project_dir/scripts/resolve-stable-service.mjs"
supervisor="$project_dir/scripts/stable-service-lease.mjs"
if [[ ! -f "$resolver" || ! -f "$supervisor" ]]; then
  log_status "stable-resolver-missing"
  echo "稳定服务检查程序缺失；未启动或改用当前源码。"
  pause_before_close
  exit 1
fi
unset NODE_OPTIONS NODE_PATH
if [[ -f "$project_dir/scripts/launcher-runtime.mjs" ]]; then
  if ! project_node="$(node "$project_dir/scripts/launcher-runtime.mjs" "$project_dir" --path)"; then
    log_status "project-runtime-invalid"
    echo "同舟专用运行环境核对失败，未改用其他环境。"
    pause_before_close
    exit 1
  fi
  if [[ -n "$project_node" ]]; then
    export PATH="${project_node:h}:$PATH"
  fi
fi
if ! preview_json="$(node "$resolver" preview --root "$project_dir")"; then
  log_status "stable-selection-invalid"
  pause_before_close
  exit 1
fi
if ! preview_paths="$(node -e '
  const fs = require("node:fs"), path = require("node:path");
  const preview = JSON.parse(fs.readFileSync(0, "utf8"));
  const fields = [preview.sourceDirectory, preview.dataDirectory];
  if (preview.state !== "preview" || preview.launchAuthorized !== false ||
      fields.some(value => typeof value !== "string" || !path.isAbsolute(value) || /[\u0000-\u001f\u007f]/.test(value))) {
    throw Error("稳定服务预览格式无效；未启动服务");
  }
  console.log(fields.join("\n"));
' <<< "$preview_json")"; then
  log_status "stable-selection-invalid"
  pause_before_close
  exit 1
fi
preview_fields=("${(@f)preview_paths}")
if (( ${#preview_fields} != 2 )); then
  log_status "stable-preview-invalid"
  pause_before_close
  exit 1
fi
service_source="${preview_fields[1]}"
service_data="${preview_fields[2]}"
# These paths describe the preview only. Never create/write a cached data root;
# the supervisor will resolve both paths again inside the maintenance lease.

if [[ ! -d "$service_source/node_modules" || ! -f "$service_source/apps/web/dist/index.html" ]]; then
  log_status "project-build-missing"
  echo "尚未完成首次安装或页面构建。请按 README 的首次安装步骤运行 npm ci 和 npm run build。"
  pause_before_close
  exit 1
fi

if [[ "${1:-}" == "--check" ]]; then
  log_status "preflight-ok"
  echo "启动环境预检查通过：Node.js $(node --version)，npm $(npm --version)。启动时会再次核对原资料及维护状态。"
  echo "启动源码：$service_source"
  echo "资料目录：$service_data"
  exit 0
fi

if curl --fail --silent --max-time 2 "$url/api/bootstrap-status" >/dev/null; then
  log_status "service-already-running"
  echo "协作台已经在运行，正在打开网页。"
  launch_browser || pause_before_close
  exit 0
fi

log_status "service-start-requested"
echo "正在启动协作台。首次建号凭证会显示在这个窗口；建号后不再需要它。"
echo "请保持这个窗口打开；要停止服务，在窗口中按 Control+C。"

(
  for attempt in {1..40}; do
    if curl --fail --silent --max-time 1 "$url/api/bootstrap-status" >/dev/null; then
      launch_browser
      exit 0
    fi
    sleep 0.5
  done
  echo "网页没有自动打开。请检查上方报错，或手动访问 $url/"
) &

node "$supervisor" start --root "$project_dir"
result=$?
log_status "service-exit status=$result"
echo "协作台已停止（退出码 $result）。"
pause_before_close
exit "$result"
