# qori-api: Bun + Elysia + Prisma.
# Debian-based Bun image: Prisma's default engine (debian-openssl) works cleanly.
FROM oven/bun:1
WORKDIR /app

# Dependencies first (cached layer). The lockfile is the truth: fail if it drifts.
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY prisma ./prisma
RUN bunx prisma generate

COPY . .

ENV NODE_ENV=production PORT=3000
# Lets /api/health say which commit is running.
ARG SOURCE_COMMIT
ENV SOURCE_COMMIT=$SOURCE_COMMIT
USER bun
EXPOSE 3000

# Traffic only reaches the container once it can answer with the database up.
HEALTHCHECK --interval=15s --timeout=8s --start-period=40s --retries=4 \
  CMD bun -e "const r = await fetch('http://127.0.0.1:3000/api/health'); process.exit(r.ok ? 0 : 1)"

# `exec` hands signals to the server, so a deploy lets it finish what it's doing.
CMD ["sh", "-c", "bunx prisma migrate deploy && exec bun src/index.ts"]
