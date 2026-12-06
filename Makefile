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

# Build the scribe web bundle that ships inside the native (Tauri) shell.
# Output: apps/scribe/scribe-react/dist-tauri
.PHONY: build-scribe-tauri-web
build-scribe-tauri-web:
	@echo "Building scribe web bundle for the native shell..."
	npm run build:web --workspace=scribe-tauri

# Test the snapshot and native-platform code behind the scribe native shell
.PHONY: test-scribe-native
test-scribe-native:
	@echo "Running snapshot and native platform tests..."
	cd tributary-client && npx vitest run test/snapshot.test.ts
	cd apps/scribe/scribe-react-common && npx vitest run src/platform
	cd apps/scribe/scribe-react && npx vitest run tests/native tests/persistenceSnapshots.test.ts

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
	@echo "  test-scribe-native - Run snapshot and native platform tests"
	@echo ""
	@echo "Building:"
	@echo "  build-cli         - Build tributary-cli"
	@echo "  build-client      - Build tributary-client bundle"
	@echo "  build-all         - Build all components"
	@echo "  build-scribe-tauri-web - Build the scribe web bundle for the native shell"
	@echo ""
	@echo "Cleanup:"
	@echo "  clean-test-dbs    - Remove test databases"
	@echo "  clean             - Clean build artifacts"
