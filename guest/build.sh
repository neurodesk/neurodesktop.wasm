#!/bin/sh
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
output=${1:-"$root/public/images/neurodesktop.erofs"}
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
docker buildx build --platform linux/arm64 --output "type=local,dest=$scratch" "$root/guest"
mkdir -p -- "$(dirname -- "$output")"
mv -- "$scratch/neurodesktop.erofs" "$output"
printf 'Built %s\n' "$output"
