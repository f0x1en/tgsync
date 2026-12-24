# Dev shortcuts. Once: `npm install`.

.PHONY: check install phone

check: ## what CI runs: type check, build main.js, tests
	npm run build && npm test

install: ## build and copy the plugin into VAULT=~/path/to/vault
	@test -n "$(VAULT)" || { echo "usage: make install VAULT=~/path/to/vault"; exit 1; }
	npm run -s build && mkdir -p "$(VAULT)/.obsidian/plugins/tgsync" && cp main.js manifest.json styles.css "$(VAULT)/.obsidian/plugins/tgsync/"

phone: ## build and copy the plugin onto an Android phone over adb, into PHONE_VAULT (default /sdcard/vaults/c); then reload it in Obsidian
	npm run -s build && adb push main.js manifest.json styles.css "$(or $(PHONE_VAULT),/sdcard/vaults/c)/.obsidian/plugins/tgsync/"
