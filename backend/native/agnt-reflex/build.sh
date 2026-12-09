#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")"
mkdir -p build

ARCH="$(uname -m)"
FLAGS="-O3 -std=c++17 -DNDEBUG -pthread"
if [ "$ARCH" = "x86_64" ] || [ "$ARCH" = "amd64" ]; then
  FLAGS="$FLAGS -mavx2 -mfma"
fi

c++ $FLAGS agnt_reflex.cpp -o build/agnt-reflex
echo "BUILD OK: build/agnt-reflex ($ARCH)"
