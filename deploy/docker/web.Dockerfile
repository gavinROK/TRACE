# TRACE web. Build context: the repository root.
FROM node:22-bookworm-slim AS build
WORKDIR /repo
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/mcp-server/package.json packages/mcp-server/
RUN npm ci --workspace apps/web --include-workspace-root
COPY apps/web apps/web
# The browser reaches the API on the same origin, under this prefix
# (the reverse proxy strips it) — so one image works on any hostname.
ARG NEXT_PUBLIC_TRACE_API_BASE_URL=/trace-api
ENV NEXT_PUBLIC_TRACE_API_BASE_URL=$NEXT_PUBLIC_TRACE_API_BASE_URL
RUN npm run build --workspace apps/web

FROM node:22-bookworm-slim
WORKDIR /repo
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOME=/tmp npm_config_cache=/tmp/.npm npm_config_update_notifier=false
COPY --from=build /repo /repo
WORKDIR /repo/apps/web
USER node
EXPOSE 3000
CMD ["npx", "--no-install", "next", "start", "-p", "3000", "-H", "0.0.0.0"]
