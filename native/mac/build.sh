#!/bin/sh
# Build the ShareAnw macOS input helper -> native/mac/build/shareanw-input
set -e
cd "$(dirname "$0")"
mkdir -p build
swiftc -O ShareAnwInput.swift -o build/shareanw-input \
  -framework CoreGraphics -framework AppKit
echo "[build] OK -> native/mac/build/shareanw-input"
