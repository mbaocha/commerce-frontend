#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
deps=$(realpath "${CHAT_COMPAT_MODULES:?Use the isolated pinned dependency directory}")
[[ $(node -p 'require(process.argv[1]).version' "$deps/@assistant-ui/react/package.json") == 0.15.41 ]]
work=$(mktemp -d)
trap 'rm -r -- "$work"' EXIT
output=${1:?Absolute path to new private screenshots directory}
[[ $output = /* ]]
mkdir -m 700 "$output"
mkdir "$work/app"
for file in *.tsx.in; do cp "$file" "$work/app/${file%.in}"; done
cp widget.css "$work/app/"
cp browser.cjs "$work/"
cd "$work"
ln -s "$deps" node_modules
echo '{"private":true}' >package.json
echo 'module.exports={experimental:{cpus:1},outputFileTracingRoot:__dirname}' >next.config.js
echo 'module.exports={plugins:{tailwindcss:{content:["./app/*.tsx"]},autoprefixer:{}}}' >postcss.config.js
cat >tsconfig.json <<'JSON'
{"compilerOptions":{"strict":true,"noUncheckedIndexedAccess":true,"noImplicitReturns":true,"target":"es2020",
"lib":["dom","dom.iterable","esnext"],"module":"esnext","moduleResolution":"bundler","jsx":"preserve",
"esModuleInterop":true,"skipLibCheck":true,"isolatedModules":true,"types":["node","react"],"noEmit":true},
"include":["app/**/*.tsx",".next/types/**/*.ts"]}
JSON
export NEXT_TELEMETRY_DISABLED=1 npm_config_offline=true NEXT_IGNORE_INCORRECT_LOCKFILE=1
node -e 'for (const p of ["react","react-dom","@types/react","typescript","next","tailwindcss","playwright"]) console.log(p,require(p+"/package.json").version)'
node_modules/.bin/next build
node_modules/.bin/tsc --noEmit
node browser.cjs "$output"
