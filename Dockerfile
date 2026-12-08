# A Sussy Baka's Guide to Yale. No npm dependencies, so this is Node plus the source.
#   docker build -t sussy-map .
#   docker run -d -p 3000:3000 -v sussy-map-data:/data -e GOOGLE_CLIENT_ID=... -e PUBLIC_URL=http://localhost:3000 sussy-map
FROM node:24-alpine

WORKDIR /app
COPY package.json server.js google.js docker-entrypoint.sh ./
COPY public ./public
COPY scripts ./scripts

# Building data, nicknames and notes all live here; mount a volume on it.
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
