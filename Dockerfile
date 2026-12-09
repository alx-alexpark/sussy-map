# A Sussy Baka's Guide to Yale: the Next.js app, built, on Node.
# Needs a Postgres database: compose.yml starts one alongside.
#   docker build -t sussy-map .
#   docker run -d -p 3000:3000 -v sussy-map-data:/data -e GOOGLE_CLIENT_ID=... -e DATABASE_URL=postgres://... sussy-map

FROM node:24-alpine AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && rm -rf .next/cache && npm prune --omit=dev && npm cache clean --force

FROM node:24-alpine
WORKDIR /app
COPY --from=build /app/package.json /app/server.mjs /app/next.config.mjs /app/docker-entrypoint.sh ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/.next ./.next
COPY --from=build /app/public ./public
COPY --from=build /app/scripts ./scripts
COPY --from=build /app/lib ./lib

# Building data and the session secret live here (everything else is in
# Postgres); mount a volume on it.
ENV DATA_DIR=/data \
    PORT=3000 \
    NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1
RUN mkdir -p /data && chown node:node /data && chmod +x docker-entrypoint.sh
VOLUME /data
USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=60s \
  CMD wget -q --spider http://127.0.0.1:3000/login || exit 1

ENTRYPOINT ["./docker-entrypoint.sh"]
