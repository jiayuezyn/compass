# Compass web app + API (server.js): Node 20 + Playwright Chromium for the
# JS-shell render tier. The render tier is optional at runtime — the image is
# bigger than a plain node image because Chromium is bundled for one-command runs.
FROM node:20-slim

WORKDIR /app
COPY package.json package-lock.json ./
# Chromium is not needed inside CI; in this image it is preinstalled below.
RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --omit=dev
COPY . .
RUN npx playwright install --with-deps chromium

ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "server.js"]
