# A Sussy Baka's Guide to Yale

A password-protected (or Yale sign-in) map of Yale's buildings where your group can give buildings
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
| `MAP_PASSWORD`   | (none)           | The shared password. Changing it signs everyone out. Leave unset to allow only Yale sign-in. |
| `GOOGLE_CLIENT_ID` | (off)          | Turns on Yale sign-in (see below). |
| `PUBLIC_URL`     | `http://localhost:$PORT` | Where people reach the site; Google sends them back to `PUBLIC_URL/auth/google/callback`. |
| `ADMIN_EMAILS`   | `a.x.park@yale.edu` | Comma-separated Yale addresses that can always sign in and manage who else can. |
| `GOOGLE_JWKS_FILE` | (fetch from Google) | Read Google's public keys from this file instead of fetching them (for servers with no network). |
| `PORT`           | `3000`           | Port to listen on. |
| `HOST`           | all interfaces   | Address to listen on, e.g. `127.0.0.1` behind a proxy. |
| `COOKIE_SECURE`  | off              | Set to `1` when serving over HTTPS (recommended in production). |
| `TRUST_PROXY`    | off              | Set to `1` behind a reverse proxy so login rate limiting is per visitor. |
| `DATA_DIR`       | `./data`         | Where `buildings.json` and `edits.json` live. |
| `SESSION_SECRET` | from password    | Separate secret for signing login cookies. Required without `MAP_PASSWORD`. |
| `CATEGORY`       | `Buildings`      | (import only) Which map.yale.edu category to copy. |

## Yale sign-in

With `GOOGLE_CLIENT_ID` set, the login page also shows `[sign in with CAS]`. It goes
to Google with `hd=yale.edu`, and Google hands Yale accounts straight to Yale's
CAS (NetID) page. The server then checks Google's signed ID token (signature,
issuer, audience, expiry, nonce, `email_verified`, and `hd` = `yale.edu`).

Only listed people get in. Admins (`ADMIN_EMAILS`, plus anyone made admin in the
app) see `[people]` in the sidebar, where they add and remove `@yale.edu`
addresses and make other admins. Removing someone signs them out right away.
People who sign in but aren't listed see their address and "not on the list",
so they can send it to an admin. The list is in `data/users.json`.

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
- `data/users.json`: who can use Yale sign-in, and who's an admin.
- `data/edits.json`: your nicknames and markdown notes (one document per building), keyed by building id. **Back this file up.** Re-importing never touches it.

## Nix

```bash
nix build                     # result/bin/sussy-map and result/bin/sussy-map-import
nix develop                   # shell with Node
```

The flake also has a NixOS module. The map runs with **no network access at
all**: systemd opens a Unix socket that only your reverse proxy's group can use and
hands it to the server. Only a separate one-time unit, `sussy-map-import`, gets
network access, to download the building data. With Yale sign-in on, an hourly
`sussy-map-google-keys` unit (same sandbox, with network) saves Google's public
keys into the state folder for the server to read.

```nix
{
  inputs.sussy-map.url = "github:alx-alexpark/sussy-map";
  # ...
  imports = [ sussy-map.nixosModules.default ];
  services.sussy-map.enable = true;   # socketGroup defaults to "caddy"
  # Optional Yale sign-in; also add GOOGLE_CLIENT_ID=... to the environment file.
  services.sussy-map.url = "https://map.example.com";
  services.sussy-map.google.enable = true;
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
