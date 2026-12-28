GOLANGCI_VERSION := v2.16.0

.PHONY: server-lint server-test server-test-integration dev-up dev-down
server-lint:
	cd server && go vet ./... && go run github.com/golangci/golangci-lint/v2/cmd/golangci-lint@$(GOLANGCI_VERSION) run --allow-parallel-runners ./...
server-test:
	cd server && go test ./...
server-test-integration:
	cd server && go test -tags integration ./...
dev-up:
	docker compose -f deploy/dev/compose.yaml up -d --wait
dev-down:
	docker compose -f deploy/dev/compose.yaml down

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
gen-check:
	pnpm --filter @nerveagents/protocol gen --check

.PHONY: setup lint typecheck test test-integration build check
setup:
	pnpm install --frozen-lockfile
	cd server && go mod download
lint: server-lint node-lint
typecheck: node-typecheck
test: server-test node-test
test-integration: server-test-integration
build: node-build server-build
check: gen-check lint typecheck test test-integration build
