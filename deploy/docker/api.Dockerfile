# TRACE API. Build context: the repository root.
FROM node:22-bookworm-slim AS build
WORKDIR /repo
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
ENV CHECKPOINT_DISABLE=1
COPY package.json package-lock.json VERSION ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/mcp-server/package.json packages/mcp-server/
# The API's postinstall runs `prisma generate`, which needs the schema.
COPY apps/api/prisma apps/api/prisma
RUN npm ci --workspace apps/api --workspace packages/mcp-server --include-workspace-root
COPY apps/api apps/api
COPY packages/mcp-server packages/mcp-server
# The API, and the MCP bridge it hands out: one self-contained file, built here so that what a
# client downloads from this server is always the bridge that goes with this API.
RUN npm run build --workspace apps/api && npm run bundle --workspace packages/mcp-server

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates tini && rm -rf /var/lib/apt/lists/*
WORKDIR /repo
# Runs as whatever unprivileged uid the deployment gives it (so it can
# read its secret files); nothing in the image needs to be written.
ENV NODE_ENV=production HOME=/tmp npm_config_cache=/tmp/.npm npm_config_update_notifier=false CHECKPOINT_DISABLE=1 PORT=4000
COPY --from=build /repo /repo
COPY deploy/docker/api-entrypoint.sh /usr/local/bin/trace-api
RUN chmod 0755 /usr/local/bin/trace-api
USER node
EXPOSE 4000
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/trace-api"]
CMD ["serve"]
