# A Sussy Baka's Guide to Yale: Node, the source, and pg (the Postgres driver).
# Needs a Postgres database: compose.yml starts one alongside.
#   docker build -t sussy-map .
#   docker run -d -p 3000:3000 -v sussy-map-data:/data -e GOOGLE_CLIENT_ID=... -e DATABASE_URL=postgres://... sussy-map
FROM node:24-alpine

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server.js google.js db.js mail.js docker-entrypoint.sh ./
COPY public ./public
COPY scripts ./scripts

# Building data lives here (everything else is in Postgres); mount a volume on it.
ENV DATA_DIR=/data \
    PORT=3000 \
    NODE_ENV=production
RUN mkdir -p /data && chown node:node /data && chmod +x docker-entrypoint.sh
VOLUME /data
USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=60s \
  CMD wget -q --spider http://127.0.0.1:3000/login || exit 1

ENTRYPOINT ["./docker-entrypoint.sh"]
