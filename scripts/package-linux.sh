#!/usr/bin/env bash
# Produce a portable release for the Docker daemon's Linux architecture.
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
umask 077
mkdir -p test-results
work=$(mktemp -d test-results/bundle.XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
name=penpot-better-mcp-linux
mkdir "$work/$name"
docker build --provenance=false --iidfile "$work/$name/server-image.id" .
id=$(<"$work/$name/server-image.id")
arch=$(docker image inspect "$id" --format '{{.Architecture}}')
[[ "$(docker image inspect "$id" --format '{{.Os}}')" == linux ]] || { echo "Expected a Linux image" >&2; exit 1; }
docker image save -o "$work/$name/server-image.tar" "$id"
cp setup compose.yaml LICENSE "$work/$name/"
cp docs/linux.md docs/linux.zh-TW.md "$work/$name/"
archive="$name-$arch-${id:7:12}.tar.gz"
compress=(gzip -1)
if command -v pigz >/dev/null; then compress=(pigz -1 -p 2); fi
tar -C "$work" -cf - "$name" | "${compress[@]}" >"$work/$archive"
mv "$work/$archive" test-results/
(cd test-results && sha256sum "$archive" >"$archive.sha256")
printf 'Linux bundle • test-results/%s\n' "$archive"
