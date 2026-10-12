FROM node:22-alpine
RUN corepack enable

EXPOSE 3000
WORKDIR /app
ENV NODE_ENV=production

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm build

# one process, bulk exports are staged under TMPDIR
CMD ["pnpm", "start"]
