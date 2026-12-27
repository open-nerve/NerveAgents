GOLANGCI_VERSION := v2.16.0

.PHONY: server-lint server-test server-test-integration dev-up dev-down
server-lint:
	cd server && go vet ./... && go run github.com/golangci/golangci-lint/v2/cmd/golangci-lint@$(GOLANGCI_VERSION) run ./...
server-test:
	cd server && go test ./...
server-test-integration:
	cd server && go test -tags integration ./...
dev-up:
	docker compose -f deploy/dev/compose.yaml up -d --wait
dev-down:
	docker compose -f deploy/dev/compose.yaml down

.PHONY: setup lint typecheck test test-integration build check
setup:
	pnpm install --frozen-lockfile
	cd server && go mod download
lint: server-lint
	pnpm -r lint
	pnpm exec prettier --check .
typecheck:
	pnpm -r typecheck
test: server-test
	pnpm -r test
test-integration: server-test-integration
build:
	pnpm -r build
	cd server && go build ./...
check: lint typecheck test test-integration build
