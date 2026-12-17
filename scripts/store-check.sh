#!/bin/sh
# The Obsidian store's review, run here before tagging a release: scripts/store-check.sh
# Same tools as the store: eslint-plugin-obsidianmd on the shipped .ts, stylelint-config-obsidianmd on
# every committed .css, npm audit. They live in a cache folder, not in package.json (the store scans that too).
# Exit 1 on any error or warning: a warning still shows on the release page.
set -u
cd "$(dirname "$0")/.."
REPO=$(pwd)
T="${XDG_CACHE_HOME:-$HOME/.cache}/tgsync-store-check"
mkdir -p "$T"
[ -d "$T/node_modules/eslint-plugin-obsidianmd" ] && [ -d "$T/node_modules/stylelint-config-obsidianmd" ] ||
  npm i --prefix "$T" --no-audit --no-fund --silent eslint@9 eslint-plugin-obsidianmd typescript-eslint stylelint stylelint-config-obsidianmd || exit 1
cat > "$T/eslint.config.mjs" <<EOF
import obsidianmd from "eslint-plugin-obsidianmd";
export default [
  ...obsidianmd.configs.recommended,
  { languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: "$REPO" } } },
];
EOF
# the store reports only its own CSS rules, not stylelint-config-standard's layout rules
cat > "$T/.stylelintrc.json" <<'EOF'
{ "extends": "stylelint-config-obsidianmd",
  "rules": { "comment-empty-line-before": null, "declaration-block-single-line-max-declarations": null } }
EOF
rc=0
echo "== ESLint (eslint-plugin-obsidianmd)"
# the code that ships in main.js; tests, dev scripts and wasm-bindgen types were never flagged by the store
git ls-files 'src/*.ts' 'host/src/*.ts' | xargs "$T/node_modules/.bin/eslint" -c "$T/eslint.config.mjs" --no-warn-ignored --max-warnings 0 || rc=1
echo "== Stylelint (stylelint-config-obsidianmd)"
git ls-files '*.css' | xargs "$T/node_modules/.bin/stylelint" -c "$T/.stylelintrc.json" --formatter unix --max-warnings 0 || rc=1
echo "== npm audit"
npm audit --omit=dev || rc=1
[ $rc = 0 ] && echo "store-check: clean" || echo "store-check: fix the lines above before tagging"
exit $rc
