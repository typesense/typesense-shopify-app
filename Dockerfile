FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/storefront/package.json packages/storefront/
COPY packages/storefront-config/package.json packages/storefront-config/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

# the server build inlines the workspace packages, so only the app's own runtime dependencies are installed
FROM node:22-alpine
RUN apk add --no-cache tini && corepack enable
WORKDIR /app
ENV NODE_ENV=production
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/storefront/package.json packages/storefront/
COPY packages/storefront-config/package.json packages/storefront-config/
RUN pnpm install --frozen-lockfile --prod --filter typesense-shopify && rm -rf /root/.cache /root/.local/share/pnpm
COPY --from=build /app/build ./build

USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO /dev/null "http://127.0.0.1:${PORT:-3000}/healthz" || exit 1
# the app stops its work on SIGTERM, then sends the signal to itself again. node as pid 1 would ignore that one, and
# a connection still open would keep it running until docker kills it. bulk exports are staged under TMPDIR
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node_modules/.bin/react-router-serve", "./build/server/index.js"]
