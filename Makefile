GOLANGCI_VERSION := v2.16.0
SQLC := go run github.com/sqlc-dev/sqlc/cmd/sqlc@v1.32.0

.PHONY: server-lint server-test server-test-integration dev-up dev-down
server-lint:
	cd server && go vet ./... && go run github.com/golangci/golangci-lint/v2/cmd/golangci-lint@$(GOLANGCI_VERSION) run --allow-parallel-runners ./...
server-test:
	cd server && go test -race ./...
server-test-integration:
	cd server && go test -race -tags integration ./...
# The random test of the whole server with many rounds: make test-random ROUNDS=2000
# SEED repeats a run. Without it, the clock decides, and the output says what it was.
.PHONY: test-random
ROUNDS ?= 200
test-random:
	cd server && NA_RANDOM_ROUNDS=$(ROUNDS) NA_RANDOM_SEED=$(SEED) \
		go test -race -tags integration -count=1 -v -timeout 6h -run '^TestRandom$$' ./internal/app
dev-up:
	docker compose -f deploy/dev/compose.yaml up -d --wait
dev-down:
	docker compose -f deploy/dev/compose.yaml down

# The real programs against each other, while the line between them breaks: make test-sync
# T="part of a name" runs only these tests
.PHONY: build-sync test-sync test-sync-random check-sync
build-sync:
	cd server && go build -race -o ../e2e/dist/nerveagents-server ./cmd/nerveagents-server
	pnpm --filter @nerveagents/edge build
test-sync: build-sync
	pnpm --filter @nerveagents/e2e test-sync $(if $(T),-t "$(T)")
# Consecutive seeds. Repeat just one with make test-sync-random ROUNDS=1 SEED=...
test-sync-random: build-sync
	NA_SYNC_ROUNDS=$(ROUNDS) NA_SYNC_SEED=$(SEED) pnpm --filter @nerveagents/e2e test-sync
check-sync: test-sync
	NA_SYNC_ROUNDS=5 NA_SYNC_SEED=4 pnpm --filter @nerveagents/e2e test-sync

# Playwright runs the packaged programs from their own directory, just like the center image.
.PHONY: build-e2e test-e2e
build-e2e:
	pnpm --filter @nerveagents/web build --outDir ../e2e/dist/browser/web --emptyOutDir
	pnpm --filter @nerveagents/edge pack:release --out-dir ../e2e/dist/browser/edge
	cp deploy/edge/install.sh e2e/dist/browser/edge/
	cd server && go build -race -ldflags="-X main.version=$$(node -p 'require("../edge/package.json").version')" -o ../e2e/dist/browser/nerveagents-server ./cmd/nerveagents-server
test-e2e: build-e2e
	pnpm --filter @nerveagents/e2e test-e2e

# Keep the untouched v0.1 clone outside this tree. Check it before any cleanup.
.PHONY: test-upgrade
test-upgrade:
	bash e2e/verify-upgrade.sh
	bash e2e/verify-upgrade.test.sh
	$(MAKE) build-e2e build-sync
	bash e2e/verify-upgrade.sh --pair
	NA_TEST_UPGRADE=1 pnpm --filter @nerveagents/e2e test-sync -t 'V03'
	NA_TEST_UPGRADE=1 pnpm --filter @nerveagents/e2e test-e2e upgrade.spec.ts

# Uses the signed-in CLI and its quota. Always opt in to a specific agent.
.PHONY: conformance
conformance:
	@test "$$AGENT" = codex || { echo 'Usage: make conformance AGENT=codex' >&2; exit 2; }
	pnpm --filter @nerveagents/edge conformance "$$AGENT"

.PHONY: node-lint node-typecheck node-test node-build server-build
node-lint:
	pnpm -r lint
	pnpm exec prettier --check .
node-typecheck:
	pnpm -r typecheck
node-test:
	pnpm -r test
node-build:
	pnpm -r build
server-build:
	cd server && go build ./...

.PHONY: gen gen-check
gen:
	pnpm --filter @nerveagents/protocol gen
	cd server && $(SQLC) generate
gen-check:
	pnpm --filter @nerveagents/protocol gen --check
	@cd server/internal/db/dbgen && for f in *.sql.go; do test -f "../queries/$${f%.go}" || \
		{ echo "server/internal/db/dbgen/$$f: its query file is gone, delete it too"; exit 1; }; done
	cd server && $(SQLC) diff

.PHONY: setup lint typecheck test test-integration build check
setup:
	pnpm install --frozen-lockfile
	cd server && go mod download
lint: server-lint node-lint
typecheck: node-typecheck
test: server-test node-test
test-integration: server-test-integration
build: node-build server-build
check: gen-check lint typecheck test test-integration build check-sync
