FROM mcr.microsoft.com/playwright:v1.63.0-noble@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27 AS browsers

FROM browsers AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

# Keep the exact upstream Node, Chromium headless shell, libraries and fonts.
# Flatten this stage once so unused full browser binaries stay out of releases.
FROM browsers AS headless
RUN rm -rf /ms-playwright/chromium-* /ms-playwright/firefox-* /ms-playwright/webkit-* \
    && test -d /ms-playwright/chromium_headless_shell-*

FROM scratch
COPY --from=headless / /
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
ENV NODE_ENV=production PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENTRYPOINT ["node", "dist/main.js"]
CMD ["--http"]
