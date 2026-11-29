#!/bin/bash
# Rebuild site/vendor/comunica-browser.js from @comunica/query-sparql with esbuild.
# Usage: scripts/build-comunica.sh [version]   (default: the version below)
set -euo pipefail
VERSION="${1:-5.5.1}"
cd "$(dirname "$0")/.."
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
(
  cd "$TMP"
  npm init -y >/dev/null
  npm install --silent "@comunica/query-sparql@$VERSION" esbuild
  printf "import { QueryEngine } from '@comunica/query-sparql';\nwindow.Comunica = { QueryEngine };\n" > entry.js
  npx esbuild entry.js --bundle --minify --platform=browser --format=iife --target=es2020 \
    --define:process.env.NODE_ENV='"production"' --define:global=globalThis --legal-comments=eof \
    --outfile=comunica-browser.js
)
mkdir -p site/vendor
cp "$TMP/comunica-browser.js" site/vendor/comunica-browser.js
sed -i.bak "s/(v[0-9.]*, MIT licence)/(v$VERSION, MIT licence)/" site/vendor/README.md && rm -f site/vendor/README.md.bak
echo "site/vendor/comunica-browser.js rebuilt from @comunica/query-sparql@$VERSION ($(wc -c < site/vendor/comunica-browser.js) bytes)"
