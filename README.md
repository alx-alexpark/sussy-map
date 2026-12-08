# A Sussy Baka's Guide to Yale

A map of Yale's buildings where your group can give buildings nicknames and
leave notes on them. Anyone with a Yale NetID can sign in and look; people on
the list can edit. Everything is saved on the server, so everyone
sees the same names and notes.

No dependencies: just Node 18 or newer.

## Setup

```bash
npm run import                      # copy building data from map.yale.edu into data/buildings.json
GOOGLE_CLIENT_ID='…apps.googleusercontent.com' npm start   # see "Yale sign-in" below
```

Then open http://localhost:3000.

## Settings (environment variables)

| Variable         | Default          | What it does |
|------------------|------------------|--------------|
| `GOOGLE_CLIENT_ID` | (required)     | Google OAuth client ID for Yale sign-in (see below). |
| `PUBLIC_URL`     | `http://localhost:$PORT` | Where people reach the site; Google sends them back to `PUBLIC_URL/auth/google/callback`. |
| `ADMIN_EMAILS`   | `a.x.park@yale.edu` | Comma-separated Yale addresses that can always edit and manage who else can. |
| `GOOGLE_JWKS_FILE` | (fetch from Google) | Read Google's public keys from this file instead of fetching them (for servers with no network). |
| `PORT`           | `3000`           | Port to listen on. |
| `HOST`           | all interfaces   | Address to listen on, e.g. `127.0.0.1` behind a proxy. |
| `COOKIE_SECURE`  | off              | Set to `1` when serving over HTTPS (recommended in production). |
| `DATA_DIR`       | `./data`         | Where `buildings.json` and `edits.json` live. |
| `SESSION_SECRET` | made once, in `DATA_DIR/session-secret` | Secret for signing login cookies. Changing it signs everyone out. |
| `CATEGORY`       | `Buildings`      | (import only) Which map.yale.edu category to copy. |

## Yale sign-in

The login page is just `[sign in with CAS]`. It goes
to Google with `hd=yale.edu`, and Google hands Yale accounts straight to Yale's
CAS (NetID) page. The server then checks Google's signed ID token (signature,
issuer, audience, expiry, nonce, `email_verified`, and `hd` = `yale.edu`).

Anyone with a Yale account can sign in and look. Only people on the list can
change nicknames and notes. Admins (`ADMIN_EMAILS`, plus anyone made admin in
the app) see `[people]` in the sidebar, where they add and remove `@yale.edu`
addresses and make other admins. Removing someone stops their edits right away.
The list is in `data/users.json`.

It uses the OpenID Connect implicit flow (`response_type=id_token`,
`response_mode=form_post`), so there's no client secret and the server never
calls Google except to fetch its public keys (or not at all, with
`GOOGLE_JWKS_FILE`; `npm run google-keys` saves them to `data/google-jwks.json`).

To make a client: in Google Cloud console, APIs & Services → OAuth consent
screen (External, scopes `openid` and `email`), then Credentials → Create
credentials → OAuth client ID → Web application, with authorized redirect URI
`<PUBLIC_URL>/auth/google/callback` (add `http://localhost:3000/auth/google/callback`
for local testing). Only the client ID is needed.

## Data

- `data/buildings.json`: official building data (name, location, outline, address, description). Re-run `npm run import` to refresh it.
- `data/buildings.raw.json`: the unmodified records from the import, for reference.
- `data/users.json`: who can edit, and who's an admin.
- `data/session-secret`: signs login cookies. Made on first start.
- `data/edits.json`: your nicknames and markdown notes (one document per building), keyed by building id. **Back this file up.** Re-importing never touches it.

## Nix

```bash
nix build                     # result/bin/sussy-map and result/bin/sussy-map-import
nix develop                   # shell with Node
```

The flake also has a NixOS module. The map runs with **no network access at
all**: systemd opens a Unix socket that only your reverse proxy's group can use and
hands it to the server. Only a separate one-time unit, `sussy-map-import`, gets
network access, to download the building data. An hourly
`sussy-map-google-keys` unit (same sandbox, with network) saves Google's public
keys into the state folder for the server to read.

```nix
{
  inputs.sussy-map.url = "github:alx-alexpark/sussy-map";
  # ...
  imports = [ sussy-map.nixosModules.default ];
  services.sussy-map.enable = true;   # socketGroup defaults to "caddy"
  services.sussy-map.url = "https://map.example.com";
  services.caddy.virtualHosts."map.example.com".extraConfig =
    "reverse_proxy unix/${config.services.sussy-map.socket}";
}
```

On first start it creates an empty `/var/lib/secrets/sussy-map.env`: put
`GOOGLE_CLIENT_ID=...` in it (and optionally `ADMIN_EMAILS=...`), then
`systemctl restart sussy-map`.
Nicknames and notes live in `/var/lib/private/sussy-map/edits.json`. Back that
file up. `systemd-analyze security sussy-map` rates the service 0.3 (SAFE).

## Docker

```bash
echo 'GOOGLE_CLIENT_ID=...apps.googleusercontent.com' > .env
docker compose up -d          # http://localhost:3000
```

Or without compose:

```bash
docker build -t sussy-map .
docker run -d -p 3000:3000 -v sussy-map-data:/data -e GOOGLE_CLIENT_ID=... sussy-map
```

The container runs as the unprivileged `node` user. Building data, nicknames
and notes live in the `/data` volume; the building data is downloaded on first
start. Behind an HTTPS proxy, also set `COOKIE_SECURE=1` and `PUBLIC_URL`.

## Hosting elsewhere

Any host that runs Node with a persistent disk works. Put it behind HTTPS and set
`COOKIE_SECURE=1` and `PUBLIC_URL`. Hosts without a persistent disk will lose
`edits.json` on redeploy.
