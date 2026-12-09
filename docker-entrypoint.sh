#!/bin/sh
set -e
# Download the Yale building data on first start. To refresh it later, delete
# buildings.json from the volume and restart the container.
if [ ! -s "$DATA_DIR/buildings.json" ]; then
  node scripts/import-yale.mjs
fi
exec node server.mjs
