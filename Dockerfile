FROM node:26-slim AS builder

WORKDIR /app
RUN npm install -g pnpm@12.23.0

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/canvas/package.json ./packages/canvas/
COPY packages/sdk/package.json ./packages/sdk/
COPY packages/engine/package.json ./packages/engine/
COPY packages/server/package.json ./packages/server/
COPY packages/dashboard/package.json ./packages/dashboard/
COPY plugins/package.json ./plugins/

RUN pnpm install --frozen-lockfile

COPY tsconfig.base.json ./
COPY packages/dashboard ./packages/dashboard
RUN pnpm --filter @flightdeck/dashboard build

FROM node:26-slim AS runtime

WORKDIR /app
RUN npm install -g pnpm@12.23.0

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/canvas/package.json ./packages/canvas/
COPY packages/sdk/package.json ./packages/sdk/
COPY packages/engine/package.json ./packages/engine/
COPY packages/server/package.json ./packages/server/
COPY packages/dashboard/package.json ./packages/dashboard/
COPY plugins/package.json ./plugins/

RUN pnpm install --prod --frozen-lockfile

COPY packages/canvas/src ./packages/canvas/src
COPY packages/canvas/fonts ./packages/canvas/fonts
COPY packages/sdk/src ./packages/sdk/src
COPY packages/engine/src ./packages/engine/src
COPY packages/server/src ./packages/server/src
COPY plugins ./plugins
COPY --from=builder /app/packages/dashboard/dist ./packages/dashboard/dist

RUN mkdir -p /data && chown -R node:node /data

USER node

ENV NODE_ENV=production \
    FLIGHTDECK_DATA=/data \
    FLIGHTDECK_HOST=0.0.0.0 \
    FLIGHTDECK_WALL_HOST=0.0.0.0 \
    FLIGHTDECK_PORT=8771 \
    FLIGHTDECK_WALL_PORT=8770

VOLUME ["/data"]
EXPOSE 8770 8771

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8770/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["node", "packages/server/src/cli.ts"]
CMD ["start"]
