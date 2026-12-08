# A Sussy Baka's Guide to Yale

A password-protected map of Yale's buildings where your group can give buildings
nicknames and leave notes on them. Everything is saved on the server, so everyone
sees the same names and notes.

No dependencies: just Node 18 or newer.

## Setup

```bash
npm run import                      # copy building data from map.yale.edu into data/buildings.json
MAP_PASSWORD='pick-a-password' npm start
```

Then open http://localhost:3000.

## Settings (environment variables)

| Variable         | Default          | What it does |
|------------------|------------------|--------------|
| `MAP_PASSWORD`   | (required)       | The shared password. Changing it signs everyone out. |
| `PORT`           | `3000`           | Port to listen on. |
| `HOST`           | all interfaces   | Address to listen on, e.g. `127.0.0.1` behind a proxy. |
| `COOKIE_SECURE`  | off              | Set to `1` when serving over HTTPS (recommended in production). |
| `TRUST_PROXY`    | off              | Set to `1` behind a reverse proxy so login rate limiting is per visitor. |
| `DATA_DIR`       | `./data`         | Where `buildings.json` and `edits.json` live. |
| `SESSION_SECRET` | from password    | Optional separate secret for signing login cookies. |
| `CATEGORY`       | `Buildings`      | (import only) Which map.yale.edu category to copy. |

## Data

- `data/buildings.json`: official building data (name, location, outline, address, description). Re-run `npm run import` to refresh it.
- `data/buildings.raw.json`: the unmodified records from the import, for reference.
- `data/edits.json`: your nicknames and markdown notes (one document per building), keyed by building id. **Back this file up.** Re-importing never touches it.

## Nix

```bash
nix build                     # result/bin/sussy-map and result/bin/sussy-map-import
nix develop                   # shell with Node
```

The flake also has a NixOS module. The map runs with **no network access at
all**: systemd opens a Unix socket that only your reverse proxy's group can use and
hands it to the server. Only a separate one-time unit, `sussy-map-import`, gets
network access, to download the building data.

```nix
{
  inputs.sussy-map.url = "github:alx-alexpark/sussy-map";
  # ...
  imports = [ sussy-map.nixosModules.default ];
  services.sussy-map.enable = true;   # socketGroup defaults to "caddy"
  services.caddy.virtualHosts."map.example.com".extraConfig =
    "reverse_proxy unix/${config.services.sussy-map.socket}";
}
```

On first start it creates `/var/lib/secrets/sussy-map.env` with a random
`MAP_PASSWORD` (read it with `cat`, or edit it and restart `sussy-map`).
Nicknames and notes live in `/var/lib/private/sussy-map/edits.json`. Back that
file up. `systemd-analyze security sussy-map` rates the service 0.3 (SAFE).

## Docker

```bash
echo 'MAP_PASSWORD=pick-something' > .env
docker compose up -d          # http://localhost:3000
```

Or without compose:

```bash
docker build -t sussy-map .
docker run -d -p 3000:3000 -v sussy-map-data:/data -e MAP_PASSWORD=... sussy-map
```

The container runs as the unprivileged `node` user. Building data, nicknames
and notes live in the `/data` volume; the building data is downloaded on first
start. Behind an HTTPS proxy, also set `COOKIE_SECURE=1` and `TRUST_PROXY=1`.

## Hosting elsewhere

Any host that runs Node with a persistent disk works. Put it behind HTTPS and set
`COOKIE_SECURE=1` and `TRUST_PROXY=1`. Hosts without a persistent disk will lose
`edits.json` on redeploy.
