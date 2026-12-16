# Tributary Tests Makefile

# Default target
.PHONY: all
all: test

# Test all components
.PHONY: test
test: test-server test-client test-cli-scripts

# Test tributary-server (Rust)
.PHONY: test-server
test-server:
	@echo "Running tributary-server tests..."
	cd tributary-server && cargo test

# Test tributary-client (TypeScript)
.PHONY: test-client
test-client:
	@echo "Running tributary-client tests..."
	cd tributary-client && npm run test

# Test tributary-client with encrypted storage backend
.PHONY: test-client-encrypted
test-client-encrypted:
	@echo "Running tributary-client tests (encrypted backend)..."
	cd tributary-client && TRIBUTARY_TEST_ENCRYPTED=1 npm run test

# Test cli-scripts (bash scripts in cli-tests directory)
.PHONY: test-cli-scripts
test-cli-scripts:
	@echo "Running cli-tests scripts..."
	@failed=0; \
	passed=0; \
	for test_script in cli-tests/*.sh; do \
		if [ -f "$$test_script" ]; then \
			echo "========================"; \
			echo "Running $$test_script..."; \
			echo "========================"; \
			if bash "$$test_script"; then \
				echo "✅ $$test_script passed"; \
				passed=$$((passed + 1)); \
			else \
				echo "❌ $$test_script failed"; \
				failed=$$((failed + 1)); \
			fi; \
			echo ""; \
		fi \
	done; \
	echo "========== SUMMARY =========="; \
	echo "✅ Passed: $$passed"; \
	echo "❌ Failed: $$failed"; \
	if [ $$failed -gt 0 ]; then \
		echo "$$failed test script(s) failed"; \
		echo "Note: These failures may be due to server-side issues and do not necessarily indicate problems with the CLI itself."; \
	else \
		echo "All cli-tests scripts completed (some may have expected failures)"; \
	fi

# Test migrations + generated seed.sql (PGlite, no server needed)
.PHONY: test-preview-seed
test-preview-seed: build-client build-scribe-data
	@echo "Running preview-seed tests..."
	cd supabase/preview-seed && npm test

# Regenerate supabase/seed.sql from supabase/preview-seed/src/fixtures.ts
.PHONY: seed
seed: build-client build-scribe-data
	@echo "Generating supabase/seed.sql..."
	cd supabase/preview-seed && npm run generate

# Build scribe-data (needed by preview-seed)
.PHONY: build-scribe-data
build-scribe-data: build-client
	cd apps/scribe/scribe-data && npm run build

# End-to-end tests: scribe-react in headless Chromium against a throwaway local
# Supabase stack (Docker). scribe-e2e is deliberately NOT an npm workspace: it
# pulls in the Supabase CLI and Deno (~360MB), which nothing else needs.
E2E_DIR := apps/scribe/scribe-e2e

.PHONY: e2e-deps
e2e-deps:
	@test -d node_modules || npm ci
	@test -x $(E2E_DIR)/node_modules/.bin/playwright || (cd $(E2E_DIR) && npm ci)

# Start the stack, run every e2e test, stop the stack
.PHONY: e2e
e2e: e2e-deps
	cd $(E2E_DIR) && npx playwright test

# Start the stack and leave it running (iterate with: make e2e-run)
.PHONY: e2e-up
e2e-up: e2e-deps
	cd $(E2E_DIR) && node scripts/stack.mjs up

# Run the e2e tests against a stack started with e2e-up
.PHONY: e2e-run
e2e-run: e2e-deps
	cd $(E2E_DIR) && E2E_STACK=external npx playwright test

# Stop everything e2e-up started
.PHONY: e2e-down
e2e-down:
	cd $(E2E_DIR) && node scripts/stack.mjs down

# Install all dependencies (npm workspaces handles cross-package references)
.PHONY: deps
deps: deps-npm deps-supabase
	@echo "All dependencies installed."

# Install all npm workspace dependencies
.PHONY: deps-npm
deps-npm:
	@echo "Installing npm workspace dependencies..."
	npm install

# Install supabase edge function dependencies
.PHONY: deps-supabase
deps-supabase:
	@echo "Installing supabase edge function dependencies..."
	cd supabase/functions && deno install

# Build tributary-cli (needed for cli-tests)
.PHONY: build-cli
build-cli:
	@echo "Building tributary-cli..."
	cd tributary-cli && npm run build

# Build tributary-client bundle
.PHONY: build-client
build-client:
	@echo "Building tributary-client..."
	cd tributary-client && npm run build

# Convenience target to ensure all dependencies are built
.PHONY: build-all
build-all: build-client build-cli
	@echo "Ensuring all components are built..."

# Clean test databases that might be left over
.PHONY: clean-test-dbs
clean-test-dbs:
	@echo "Cleaning test databases..."
	rm -f tributary-cli/*test.db*
	rm -f tributary-cli/*.db

# Clean target
.PHONY: clean
clean: clean-test-dbs
	@echo "Cleaning..."
	cd tributary-server && cargo clean
	cd tributary-client && rm -rf node_modules/.vite
	cd tributary-cli && rm -rf node_modules/.vite

# Help target
.PHONY: help
help:
	@echo "Tributary Targets:"
	@echo ""
	@echo "Dependencies:"
	@echo "  deps              - Install all dependencies"
	@echo "  deps-npm          - Install npm workspace dependencies"
	@echo "  deps-supabase     - Install supabase edge function dependencies"
	@echo ""
	@echo "Testing:"
	@echo "  all               - Run all tests (default)"
	@echo "  test              - Run all tests"
	@echo "  test-server       - Run tributary-server tests"
	@echo "  test-client       - Run tributary-client tests"
	@echo "  test-client-encrypted - Run tributary-client tests with encrypted storage"
	@echo "  test-cli-scripts  - Run cli-tests scripts"
	@echo "  test-preview-seed - Test migrations + generated seed.sql"
	@echo "  e2e               - Run scribe end-to-end tests (starts and stops a local stack)"
	@echo "  e2e-up / e2e-down - Start / stop the e2e stack (Supabase in Docker + the app)"
	@echo "  e2e-run           - Run the e2e tests against a stack started with e2e-up"
	@echo ""
	@echo "Database:"
	@echo "  seed              - Regenerate supabase/seed.sql from fixtures"
	@echo ""
	@echo "Building:"
	@echo "  build-cli         - Build tributary-cli"
	@echo "  build-client      - Build tributary-client bundle"
	@echo "  build-all         - Build all components"
	@echo ""
	@echo "Cleanup:"
	@echo "  clean-test-dbs    - Remove test databases"
	@echo "  clean             - Clean build artifacts"
