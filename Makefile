.PHONY: install dev build lint typecheck test check demo cli bench e2e screenshots docker docker-run clean

install:      ## install dependencies exactly as locked
	npm ci

dev:          ## studio with hot reload on http://127.0.0.1:5173
	npm run dev

build:        ## static production build in dist/
	npm run build

lint:
	npm run lint

typecheck:
	npm run typecheck

test:         ## unit + integration tests (real DuckDB-Wasm in Node)
	npm test

check: lint typecheck test

demo:         ## ten-stage headless walk-through, writes demo-output/
	npm run demo

bench:
	npm run bench

e2e: build    ## browser tests (needs: npx playwright install chromium)
	npm run e2e

screenshots: build demo
	SCREENSHOTS=1 npx playwright test e2e/screenshots.spec.ts

docker:
	docker build -t datacanvas:1.0.0 .

docker-run: docker
	docker run --rm --read-only --tmpfs /tmp -p 127.0.0.1:8080:8080 datacanvas:1.0.0

clean:
	rm -rf dist demo-output test-results playwright-report coverage
