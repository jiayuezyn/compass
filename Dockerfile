# Compass web app + API (server.js): Node 24 + Playwright Chromium for the
# JS-shell render tier. The render tier is optional at runtime — the image is
# bigger than a plain node image because Chromium is bundled for one-command runs.
# Debian 13 (trixie): better-sqlite3 prebuilds need glibc >= 2.38
FROM node:24-trixie-slim

WORKDIR /app
# build tools for better-sqlite3 when no prebuilt binary matches the platform
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
# Chromium is not needed inside CI; in this image it is preinstalled below.
RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --omit=dev
COPY . .
RUN npx playwright install --with-deps chromium

ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "server.js"]
