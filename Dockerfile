# Build stage
FROM node:22.23.5-slim AS builder

RUN corepack enable

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY vendor/braces-3.0.4.tgz vendor/braces-3.0.4.tgz
COPY vendor/sprintf-js-1.1.4.tgz vendor/sprintf-js-1.1.4.tgz
COPY vendor/deepmerge-4.3.2.tgz vendor/deepmerge-4.3.2.tgz

RUN pnpm install --frozen-lockfile

COPY . .

RUN pnpm run build

# Production stage
FROM node:22.23.5-slim AS production

WORKDIR /app

ENV NODE_ENV=production

COPY --chown=node:node package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --chown=node:node --from=builder /app/node_modules ./node_modules
COPY --chown=node:node --from=builder /app/dist ./dist

EXPOSE 3000

USER node

CMD ["node", "dist/src/main.js"]
