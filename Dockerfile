FROM oven/bun:1.4.4-alpine AS builder
WORKDIR /app

COPY bun.lock package.json ./
RUN bun install --frozen-lockfile

COPY . .
RUN bun run build:css && bun run typecheck

FROM oven/bun:1.4.4-alpine AS deps
WORKDIR /app

COPY bun.lock package.json ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.4-alpine AS production
WORKDIR /app

RUN apk add --no-cache ffmpeg

COPY --from=deps /app/node_modules ./node_modules
COPY --from=builder /app/src ./src
COPY --from=builder /app/public ./public
COPY --from=builder /app/drizzle/yastream ./drizzle/yastream
COPY --from=builder /app/drizzle/supporter ./drizzle/supporter
COPY --from=builder /app/drizzle.config.ts ./drizzle.config.ts
COPY --from=builder /app/CHANGELOG.md ./CHANGELOG.md
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/tsconfig.json ./tsconfig.json

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=2 \
    CMD wget -q --spider http://127.0.0.1:55913/manifest.json || exit 1

EXPOSE 55913
ENV NODE_ENV=production
ENV PORT=55913

LABEL maintainer="Tam Thai"
LABEL description="Stremio addon to stream asian dramas, series and movie"
LABEL org.opencontainers.image.source="https://github.com/hoangtamthai/yastream"

CMD ["bun", "src/server.ts"]