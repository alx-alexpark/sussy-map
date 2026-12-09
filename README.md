# A Sussy Baka's Guide to Yale

A map of Yale's buildings where your group can give buildings nicknames and
leave notes on them. Anyone with a Yale NetID can sign in and look; people on
the list can edit. Everything is saved on the server, so everyone
sees the same names and notes.

People can also make **groups** and say when they'll be in a building
("Bass, 2–4pm, come say hi"). Everyone in the groups they pick sees it on the
map and gets an email.

It's a Next.js app (App Router) with [Better Auth](https://better-auth.com) for
sign-in and sessions. Needs Node 20.9 or newer and Postgres.

## Setup

```bash
npm install
createdb sussy                      # any Postgres database you can reach, or:
# docker run -d --name sussy-map-pg -e POSTGRES_USER=sussy -e POSTGRES_PASSWORD=sussy -p 127.0.0.1:55432:5432 postgres:17-alpine
npm run import                      # copy building data from map.yale.edu into data/buildings.json
npm run build
DATABASE_URL=postgres:///sussy GOOGLE_CLIENT_ID='…apps.googleusercontent.com' npm start   # see "Yale sign-in" below
```

Settings can also go in a `.env` file (gitignored), which Next reads. `npm run dev`
runs the development server instead.

The server creates its tables on start, Better Auth's (`user`, `session`,
`account`, `verification`) included; `npm run auth:migrate` (`auth migrate`)
does the same for Better Auth's by hand. If `data/edits.json` or
`data/users.json` exist from before Postgres, they're imported once (into empty
tables) and renamed `*.imported`.

Then open http://localhost:3000.

## Settings (environment variables)

| Variable         | Default          | What it does |
|------------------|------------------|--------------|
| `GOOGLE_CLIENT_ID` | (required)     | Google OAuth client ID for Yale sign-in (see below). |
| `GOOGLE_CLIENT_SECRET` | (none)     | Optional. With it, Better Auth's usual code flow (callback `PUBLIC_URL/api/auth/callback/google`); without it, the no-secret ID-token flow (callback `PUBLIC_URL/auth/google/callback`). |
| `SUSSY_PASSPHRASE` | (none: no back door) | Passphrase for `/sussylogin`, an anonymous view-only way in (see below). Make it long. |
| `PUBLIC_URL`     | `http://localhost:$PORT` | Where people reach the site, used for sign-in callbacks and email links. (`BETTER_AUTH_URL` works too.) |
| `ADMIN_EMAILS`   | `a.x.park@yale.edu` | Comma-separated Yale addresses that can always edit and manage who else can. |
| `DATABASE_URL`   | (`PG*` variables) | Postgres to use, e.g. `postgres://user:pass@host/db`. Without it, the usual `PGHOST`, `PGDATABASE`, `PGUSER`, … apply. |
| `SMTP_URL`       | (none: email waits) | Where to send email, e.g. `smtps://user:pass@smtp-relay.brevo.com:465`. See "Email". |
| `MAIL_FROM`      | (none)           | From address, e.g. `Sussy Map <map@example.com>`. |
| `MAIL_IN_SERVER` | `1`              | `0`: the server only queues email, and `scripts/send-mail.mjs` (run on a timer) sends it. |
| `GOOGLE_JWKS_FILE` | (fetch from Google) | Read Google's public keys from this file instead of fetching them (for servers with no network). |
| `PORT`           | `3000`           | Port to listen on. |
| `HOST`           | all interfaces   | Address to listen on, e.g. `127.0.0.1` behind a proxy. |
| `COOKIE_SECURE`  | on when `PUBLIC_URL` is `https://` | `1` forces `Secure` cookies. |
| `DATA_DIR`       | `./data`         | Where `buildings.json` (and the session secret) live. |
| `BETTER_AUTH_SECRET` | made once, in `DATA_DIR/session-secret` | Signs sessions (`openssl rand -hex 32`). The old name `SESSION_SECRET` still works. Changing it signs everyone out. |
| `CATEGORY`       | `Buildings`      | (import only) Which map.yale.edu category to copy. |

## Yale sign-in

The login page leads with `[sign in with CAS]`. It goes
to Google with `hd=yale.edu`, and Google hands Yale accounts straight to Yale's
CAS (NetID) page. Better Auth then makes the session (`lib/auth.ts`).

There are two ways that last step can work:

- **With `GOOGLE_CLIENT_SECRET`**: Better Auth's usual flow. Google sends people
  back to `/api/auth/callback/google` with a code, and the server trades it for
  tokens, so the server has to be able to reach Google.
- **Without it**: Google posts a signed ID token back through the browser. The
  server checks it (signature, issuer, audience, expiry, nonce, `email_verified`,
  and `hd` = `yale.edu`) and hands it to Better Auth's ID-token sign-in.

Anyone with a Yale account can sign in and look. Only people on the list can
change nicknames and notes. Admins (`ADMIN_EMAILS`, plus anyone made admin in
the app) see `[people]` in the sidebar, where they add and remove `@yale.edu`
addresses and make other admins. Removing someone stops their edits right away.
The list is in `data/users.json`.

The no-secret flow is the OpenID Connect implicit flow (`response_type=id_token`,
`response_mode=form_post`): the server never calls Google except to fetch its
public keys (or not at all, with `GOOGLE_JWKS_FILE`; `npm run google-keys` saves
them to `data/google-jwks.json`). The NixOS module uses it.

Either way, only `@yale.edu` addresses get accounts. There are no passwords:
Yale sign-in is the only way in.

### `/sussylogin`

To show the map to someone without a NetID, set `SUSSY_PASSPHRASE`. Then
`/sussylogin` (linked from nowhere) takes that passphrase and signs them in
anonymously. They can look at everything: buildings, nicknames, notes. They
can't change anything, can't make or join groups or plans, so can't cause any
email, and don't show up under `[people]`. Wrong guesses wait a second each, and
after 10 in a minute it stops checking until the minute is up. Without the
setting, the page is a 404. Changing the passphrase doesn't sign out anyone who
already came in with the old one; changing `BETTER_AUTH_SECRET` does (everyone).

To make a client: in Google Cloud console, APIs & Services → OAuth consent
screen (External, scopes `openid` and `email`), then Credentials → Create
credentials → OAuth client ID → Web application, with authorized redirect URI
`<PUBLIC_URL>/auth/google/callback` (add `http://localhost:3000/auth/google/callback`
for local testing). With a client secret, the redirect URI is
`<PUBLIC_URL>/api/auth/callback/google` instead. Put the secret in
`GOOGLE_CLIENT_SECRET`.

## Groups and plans

Under `[groups]` anyone signed in (viewers too) can make a group and add
`@yale.edu` addresses. People are in right away and get an email saying who
added them. Anyone in a group can add people and anyone can leave; whoever made it
can also remove people, rename it or delete it. A group holds up to 50 people.

In a building's panel, `who'll be here` lists the plans you can see there, and
the form below it adds yours: a date, a time span (under 24 hours, up to 90
days ahead) and an optional note. Every group you're in starts ticked; untick
any that shouldn't know. Everyone in the ticked groups (once each, however many
groups you share) sees the plan and gets an email linking to the building. With
no groups ticked, only you see it. When someone in your groups has a plan
coming up, a `friends` box appears at the top of the sidebar.

To keep this from being used for spam, each person can post 30 plans and add
100 people to groups a day.

## Email

Email waits in the `outbox` table and goes out over SMTP, with retries for
about 2 hours. An address that bounces (5xx) isn't tried again. Any SMTP service works.
Free ones that fit a small site:

- **Brevo**: 300 emails a day free. SMTP at `smtp-relay.brevo.com:587`, using your
  SMTP login and key from its settings. You can send from a single verified address,
  with no domain of your own needed.
- **Resend**: 3,000 a month (100 a day) free. `smtps://resend:<API key>@smtp.resend.com:465`.
  Needs a domain you can add DNS records to.

```bash
SMTP_URL='smtp://<login>:<smtp key>@smtp-relay.brevo.com:587' MAIL_FROM='Sussy Map <you@example.com>' npm start
```

`smtp://` upgrades with STARTTLS and refuses to send unencrypted except to
localhost; `smtps://` uses TLS from the start. URL-encode `@` and `:` in the
login or password.

## Data

- `data/buildings.json`: official building data (name, location, outline, address, description). Re-run `npm run import` to refresh it.
- `data/buildings.raw.json`: the unmodified records from the import, for reference.
- `data/session-secret`: signs sessions (unless `BETTER_AUTH_SECRET` is set). Made on first start.
- Postgres: Better Auth's accounts and sessions (`user`, `account`,
  `session`, `verification`), nicknames and markdown notes (`edits`), roles (`users`), `groups`
  and `group_members`, plans (`visits`, `visit_groups`; a week after they end
  they're deleted), and queued email (`outbox`). **Back this up** (`pg_dump`).
  Re-importing buildings never touches it.

## Tests

```bash
npm test                                            # skips the server tests
npm run build && TEST_DATABASE_URL=postgres:///sussy_test npm test   # all of them. WIPES that database.
```

The server tests run the built app (`server.mjs`), so build first.

## Nix

```bash
nix build                     # result/bin/sussy-map, -import, -google-keys, -send-mail
nix develop                   # shell with Node
```

The flake also has a NixOS module. The map runs with **no network access at
all**: systemd opens a Unix socket that only your reverse proxy's group can use and
hands it to the server. Only a separate one-time unit, `sussy-map-import`, gets
network access, to download the building data. An hourly
`sussy-map-google-keys` unit (same sandbox, with network) saves Google's public
keys into the state folder for the server to read. The module turns on
`services.postgresql` with a `sussy-map` database and role, which the server
reaches over the local socket with peer auth (no password). Email is queued by
the server and sent by `sussy-map-send-mail`, which runs every minute with network
access.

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
`GOOGLE_CLIENT_ID=...` in it (and optionally `ADMIN_EMAILS=...`, and
`SMTP_URL=...` and `MAIL_FROM=...` for email), then `systemctl restart sussy-map`.
Everything people make is in the `sussy-map` Postgres database. Back it up. To
bring over an old `edits.json`/`users.json`, put them in `/var/lib/private/sussy-map/`
before the first start. `systemd-analyze security sussy-map` rates the service 0.3 (SAFE).

## Docker

```bash
cat > .env <<END
GOOGLE_CLIENT_ID=...apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=...
BETTER_AUTH_SECRET=$(openssl rand -hex 32)
PUBLIC_URL=https://map.example.com
END
docker compose up -d --build  # http://localhost:3000
```

Or without compose:

```bash
docker build -t sussy-map .
docker run -d -p 3000:3000 -v sussy-map-data:/data -e GOOGLE_CLIENT_ID=... sussy-map
```

Compose also starts Postgres (its data is in the `pg` volume; set
`POSTGRES_PASSWORD` in `.env`). Add `SMTP_URL` and `MAIL_FROM` there for email.
The container runs as the unprivileged `node` user. Building data lives in the
`/data` volume and is downloaded on first start. Behind an HTTPS proxy, set `PUBLIC_URL` to the `https://` address.

## Hosting elsewhere

Any host that runs Node and has Postgres works: `npm ci && npm run build`, then
`npm start`. Put it behind HTTPS and set `PUBLIC_URL` and `DATABASE_URL`. Without
a persistent disk, also set `BETTER_AUTH_SECRET`, and buildings are re-downloaded
on each deploy.
