#!/usr/bin/env bash
# Builds the static browser demo published at https://yakov-ashgar27.github.io/demo/wifi-doctor/
# Needs node 20+ and a node_modules folder with react, react-dom, esbuild, tailwindcss (v4) and d3-shape:
#   DEMO_NODE_MODULES=/path/to/node_modules ./browser-demo/build.sh [out-dir]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
rm -rf "$here/.build" && mkdir -p "$here/.build"
cp -r "$here/../frontend" "$here/.build/app"
cp -r "$here/overlay/." "$here/.build/app/"
cp -r "$here/common" "$here/.build/common"
node "$here/common/build.mjs" "$here/.build/app" "${1:-$here/dist}"
