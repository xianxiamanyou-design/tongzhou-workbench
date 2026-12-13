#!/bin/zsh
set -euo pipefail

script_dir="${0:A:h}"
project_dir="${script_dir:h}"
bundle="$project_dir/启动协作台.app"
workspace_only=false
if (( $# > 0 )); then
  if (( $# != 2 && $# != 3 )) || [[ "$1" != --output || "$2" != /* || "$2" != *.app || "$2" == *[[:cntrl:]]* ]] || { (( $# == 3 )) && [[ "$3" != --workspace-only ]]; }; then
    echo "用法：build-launcher.zsh [--output /准确目录/新的应用.app [--workspace-only]]" >&2
    exit 1
  fi
  if (( $# == 3 )); then workspace_only=true; fi
  bundle="$2"
  if [[ -e "$bundle" || -L "$bundle" ]]; then
    echo "指定的新应用位置已存在；未覆盖原应用。" >&2
    exit 1
  fi
fi
if [[ -L "$bundle" || "$bundle" != "${bundle:A}" ]]; then
  echo "应用输出位置不能经过符号链接或非规范路径。" >&2
  exit 1
fi

if ! command -v swiftc >/dev/null 2>&1; then
  echo "缺少 Swift 编译器。请先安装 Apple 命令行开发工具；原 .command 入口仍可使用。" >&2
  exit 1
fi

mkdir -p "$bundle/Contents/MacOS" "$bundle/Contents/Resources"
cache_dir="$project_dir/.local/tmp/launcher-swift-cache"
mkdir -p "$cache_dir"
cp "$script_dir/launcher/Info.plist" "$bundle/Contents/Info.plist"
if [[ "$workspace_only" == true ]]; then
  /usr/bin/plutil -insert TongzhouWorkspaceOnly -bool true "$bundle/Contents/Info.plist"
  /usr/bin/plutil -replace CFBundleIdentifier -string local.relay-workbench.launcher.workspace-only "$bundle/Contents/Info.plist"
  /usr/bin/plutil -replace CFBundleName -string '同舟本机工作副本' "$bundle/Contents/Info.plist"
  /usr/bin/plutil -replace CFBundleDisplayName -string '同舟本机工作副本' "$bundle/Contents/Info.plist"
fi
root_resource="$bundle/Contents/Resources/project-root.json"
# plutil quotes arbitrary Unicode/space-containing paths without shell JSON
# interpolation. The reference grants no maintenance or execution authority.
if [[ -e "$root_resource" ]]; then
  if [[ -L "$root_resource" || ! -f "$root_resource" ]]; then
    echo "项目位置资源不是普通文件；未覆盖。" >&2
    exit 1
  fi
  rm -- "$root_resource"
fi
/usr/bin/plutil -create xml1 "$root_resource"
/usr/bin/plutil -insert format -string tongzhou-classic-project-root "$root_resource"
/usr/bin/plutil -insert schemaVersion -integer 1 "$root_resource"
/usr/bin/plutil -insert projectRoot -string "$project_dir" "$root_resource"
/usr/bin/plutil -convert json "$root_resource"
chmod 600 "$root_resource"

# 部分 Command Line Tools 组合中，默认 macOS 26 SDK 与 Swift 编译器小版本不匹配。
# 启动器只使用较早的 AppKit API；本机若有兼容 SDK 就优先使用它。
sdk_args=()
compatible_sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX15.4.sdk
if [[ -d "$compatible_sdk" ]]; then
  sdk_args=(-sdk "$compatible_sdk")
fi

CLANG_MODULE_CACHE_PATH="$cache_dir" swiftc "${sdk_args[@]}" \
  -module-cache-path "$cache_dir" -swift-version 5 -O -framework AppKit \
  -o "$bundle/Contents/MacOS/RelayLauncher" \
  "$script_dir/launcher/Launcher.swift"
codesign --force --sign - "$bundle"
echo "Mac 启动小程序已生成：$bundle"
