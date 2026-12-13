#!/bin/zsh
set -euo pipefail
script_dir="${0:A:h}"
output_dir="${1:?请指定独立输出目录}"
mkdir -p "$output_dir"
sdk_args=()
for compatible_sdk in /Library/Developer/CommandLineTools/SDKs/MacOSX15.4.sdk /Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk; do
  if [[ -d "$compatible_sdk" ]]; then sdk_args=(-sdk "$compatible_sdk"); break; fi
done
cache_dir="$output_dir/swift-cache"
mkdir -p "$cache_dir"
for architecture in arm64 x86_64; do
  application="$output_dir/TongzhouSetup-$architecture.app"
  # Assemble first, then sign the complete bundle. Signing a bare Mach-O and
  # adding Info.plist later leaves an invalid application resource envelope.
  mkdir "$application"
  mkdir -p "$application/Contents/MacOS"
  cp "$script_dir/mac/Info.plist" "$application/Contents/Info.plist"
  executable="$application/Contents/MacOS/TongzhouSetup"
  CLANG_MODULE_CACHE_PATH="$cache_dir" swiftc "${sdk_args[@]}" -target "$architecture-apple-macosx13.0" \
    -module-cache-path "$cache_dir" -swift-version 5 -O -framework AppKit -framework CryptoKit \
    -o "$executable" "$script_dir/mac/TongzhouSetup.swift"
  codesign --force --sign - "$application"
  codesign --verify --deep --strict "$application"
done
