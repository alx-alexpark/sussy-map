{
  description = "A Sussy Baka's Guide to Yale: a Yale-only map with shared nicknames, notes and plans";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      # The Next.js app, built, on Node.
      #   sussy-map          the server (needs GOOGLE_CLIENT_ID, DATA_DIR and Postgres)
      #   sussy-map-import   copy the building data from map.yale.edu into DATA_DIR
      #   sussy-map-google-keys  save Google's sign-in keys into DATA_DIR
      #   sussy-map-send-mail    send the email waiting in the outbox
      packages = forAllSystems (pkgs: {
        default = pkgs.buildNpmPackage {
          pname = "sussy-map";
          version = "2.0.0";
          src = pkgs.lib.fileset.toSource {
            root = ./.;
            fileset = pkgs.lib.fileset.unions [
              ./package.json
              ./package-lock.json
              ./tsconfig.json
              ./next.config.mjs
              ./server.mjs
              ./proxy.ts
              ./instrumentation.ts
              ./app
              ./lib
              ./public
              ./scripts
            ];
          };
          # After changing package-lock.json: nix run nixpkgs#prefetch-npm-deps -- package-lock.json
          npmDepsHash = "sha256-j83j/gpYvdvw68NP3dV04EJl5wuhxk/6Q9FLDSUGjs0=";
          env.NEXT_TELEMETRY_DISABLED = "1";
          nativeBuildInputs = [ pkgs.makeWrapper ];
          installPhase = ''
            runHook preInstall
            npm prune --omit=dev
            rm -rf .next/cache
            mkdir -p $out/share/sussy-map $out/bin
            cp -r package.json next.config.mjs server.mjs .next lib public scripts node_modules $out/share/sussy-map/
            # The app's folder is read-only, so run it from there.
            makeWrapper ${pkgs.lib.getExe pkgs.nodejs} $out/bin/sussy-map \
              --chdir $out/share/sussy-map \
              --set NEXT_TELEMETRY_DISABLED 1 \
              --add-flags $out/share/sussy-map/server.mjs
            makeWrapper ${pkgs.lib.getExe pkgs.nodejs} $out/bin/sussy-map-import \
              --add-flags $out/share/sussy-map/scripts/import-yale.mjs
            makeWrapper ${pkgs.lib.getExe pkgs.nodejs} $out/bin/sussy-map-google-keys \
              --add-flags $out/share/sussy-map/scripts/google-keys.mjs
            makeWrapper ${pkgs.lib.getExe pkgs.nodejs} $out/bin/sussy-map-send-mail \
              --add-flags $out/share/sussy-map/scripts/send-mail.mjs
            runHook postInstall
          '';
          meta.mainProgram = "sussy-map";
        };
      });

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell { packages = [ pkgs.nodejs ]; };
      });

      # Runs the map with no network access at all. systemd opens a Unix socket
      # that only the reverse proxy's group can use and hands it to the server, so
      # even if someone found a way to run code in it, it couldn't reach the
      # internet, your other services, or your tailnet. Only the one-time building
      # download (sussy-map-import) and an hourly download
      # of Google's public sign-in keys (sussy-map-google-keys) get network access.
      # Yale sign-in needs no back-channel to Google: Google posts a signed ID
      # token through the browser, and the server checks it against those keys.
      #
      # Nicknames, notes, groups and plans live in Postgres (database and role
      # "sussy-map", over the local Unix socket with peer auth: no password).
      # Email goes out from its own unit (sussy-map-send-mail), which has network;
      # the server only queues it in the database.
      nixosModules.default =
        {
          config,
          lib,
          pkgs,
          ...
        }:
        let
          cfg = config.services.sussy-map;
          dataDir = "/var/lib/sussy-map";
          # Postgres over its Unix socket; the DynamicUser "sussy-map" is the role (peer auth).
          pgEnv = {
            PGHOST = "/run/postgresql";
            PGUSER = "sussy-map";
            PGDATABASE = "sussy-map";
          };

          # Shared by both units: a throwaway user that can only write its own folder.
          sandbox = {
            DynamicUser = true;
            User = "sussy-map";
            StateDirectory = "sussy-map";
            StateDirectoryMode = "0700";
            UMask = "0077";
            NoNewPrivileges = true;
            PrivateTmp = true;
            PrivateDevices = true;
            PrivateUsers = true;
            ProtectSystem = "strict";
            ProtectHome = true;
            ProtectProc = "invisible";
            ProcSubset = "pid";
            ProtectKernelTunables = true;
            ProtectKernelModules = true;
            ProtectKernelLogs = true;
            ProtectControlGroups = true;
            ProtectClock = true;
            ProtectHostname = true;
            RestrictNamespaces = true;
            RestrictRealtime = true;
            RestrictSUIDSGID = true;
            LockPersonality = true;
            RemoveIPC = true;
            SystemCallArchitectures = "native";
            SystemCallFilter = [
              "@system-service"
              "~@privileged"
            ];
            SystemCallErrorNumber = "EPERM";
            CapabilityBoundingSet = "";
            AmbientCapabilities = "";
          };
        in
        {
          options.services.sussy-map = {
            enable = lib.mkEnableOption "A Sussy Baka's Guide to Yale";
            package = lib.mkOption {
              type = lib.types.package;
              default = self.packages.${pkgs.stdenv.hostPlatform.system}.default;
              defaultText = lib.literalExpression "sussy-map.packages.\${system}.default";
              description = "The sussy-map package to run.";
            };
            socket = lib.mkOption {
              type = lib.types.str;
              default = "/run/sussy-map/http.sock";
              readOnly = true;
              description = ''
                The Unix socket to proxy to, e.g. in Caddy:
                reverse_proxy unix/''${config.services.sussy-map.socket}
              '';
            };
            socketGroup = lib.mkOption {
              type = lib.types.str;
              default = "caddy";
              description = "Group allowed to connect to the socket: your reverse proxy's.";
            };
            url = lib.mkOption {
              type = lib.types.str;
              example = "https://map.example.com";
              description = "Public address of the map. Yale sign-in sends people back to <url>/auth/google/callback.";
            };
            environmentFile = lib.mkOption {
              type = lib.types.str;
              default = "/var/lib/secrets/sussy-map.env";
              description = ''
                File with GOOGLE_CLIENT_ID=... (and optionally ADMIN_EMAILS=...,
                and SUSSY_PASSPHRASE=... for the anonymous view-only /sussylogin),
                plus SMTP_URL=... and MAIL_FROM=... for email. Leave out
                GOOGLE_CLIENT_SECRET: the server has no network, so it can't
                trade a code for tokens; sign-in uses the ID-token flow.
                If it doesn't exist, an empty one is made to fill in; then
                restart sussy-map.
              '';
            };
          };

          config = lib.mkIf cfg.enable {
            services.postgresql = {
              enable = true;
              ensureDatabases = [ "sussy-map" ];
              ensureUsers = [
                {
                  name = "sussy-map";
                  ensureDBOwnership = true;
                }
              ];
            };

            # Sends queued email (group adds, shared plans) every minute. The only
            # unit with both the database and the network.
            systemd.services.sussy-map-send-mail = {
              description = "Send email for A Sussy Baka's Guide to Yale";
              after = [
                "network-online.target"
                "postgresql.service"
                "sussy-map-secret.service"
              ];
              wants = [ "network-online.target" ];
              requires = [ "postgresql.service" ];
              startAt = "minutely";
              environment = pgEnv;
              serviceConfig = sandbox // {
                Type = "oneshot";
                EnvironmentFile = cfg.environmentFile;
                ExecStart = "${cfg.package}/bin/sussy-map-send-mail";
                RestrictAddressFamilies = [
                  "AF_INET"
                  "AF_INET6"
                  "AF_UNIX"
                ];
              };
            };

            # Kept outside the repo. The session secret is made by the server
            # itself, in the state folder.
            systemd.services.sussy-map-secret = {
              description = "Make the sussy-map environment file";
              serviceConfig = {
                Type = "oneshot";
                RemainAfterExit = true;
              };
              script = ''
                if [ ! -f ${cfg.environmentFile} ]; then
                  install -d -m 700 "$(dirname ${cfg.environmentFile})"
                  umask 077
                  printf '# Google OAuth client ID for Yale sign-in (see the sussy-map README)\n# GOOGLE_CLIENT_ID=\n# Email (see the README): SMTP_URL=smtps://user:pass@smtp.example.com:465\n# MAIL_FROM=Sussy Map <map@example.com>\n' > ${cfg.environmentFile}
                fi
              '';
            };

            # Downloads the building data the first time, so the map itself never
            # needs the network. To refresh it later:
            #   rm /var/lib/private/sussy-map/buildings.json && systemctl restart sussy-map-import sussy-map
            systemd.services.sussy-map-import = {
              description = "Download building data for A Sussy Baka's Guide to Yale";
              after = [ "network-online.target" ];
              wants = [ "network-online.target" ];
              unitConfig.ConditionPathExists = "!${dataDir}/buildings.json";
              environment.DATA_DIR = dataDir;
              serviceConfig = sandbox // {
                Type = "oneshot";
                ExecStart = "${cfg.package}/bin/sussy-map-import";
                RestrictAddressFamilies = [
                  "AF_INET"
                  "AF_INET6"
                  "AF_UNIX"
                ];
              };
            };

            # Google's public sign-in keys, for checking ID tokens. Google rotates
            # them every few weeks and publishes new ones well ahead of use.
            systemd.services.sussy-map-google-keys = {
              description = "Download Google's sign-in keys for A Sussy Baka's Guide to Yale";
              after = [ "network-online.target" ];
              wants = [ "network-online.target" ];
              startAt = "hourly";
              environment.DATA_DIR = dataDir;
              serviceConfig = sandbox // {
                Type = "oneshot";
                ExecStart = "${cfg.package}/bin/sussy-map-google-keys";
                RestrictAddressFamilies = [
                  "AF_INET"
                  "AF_INET6"
                  "AF_UNIX"
                ];
              };
            };
            systemd.timers.sussy-map-google-keys = {
              timerConfig = {
                Persistent = true;
                RandomizedDelaySec = "10m";
              };
            };

            systemd.sockets.sussy-map = {
              description = "Socket for A Sussy Baka's Guide to Yale";
              wantedBy = [ "sockets.target" ];
              listenStreams = [ cfg.socket ];
              socketConfig = {
                SocketUser = "root";
                SocketGroup = cfg.socketGroup;
                SocketMode = "0660";
                DirectoryMode = "0755";
              };
            };

            systemd.services.sussy-map = {
              description = "A Sussy Baka's Guide to Yale";
              wantedBy = [ "multi-user.target" ];
              requires = [
                "sussy-map.socket"
                "sussy-map-secret.service"
                "postgresql.service"
              ];
              wants = [
                "sussy-map-import.service"
                "sussy-map-google-keys.service"
              ];
              after = [
                "postgresql.service"
                "sussy-map.socket"
                "sussy-map-secret.service"
                "sussy-map-import.service"
                "sussy-map-google-keys.service"
              ];
              environment = {
                DATA_DIR = dataDir;
                COOKIE_SECURE = "1";
                PUBLIC_URL = cfg.url;
                GOOGLE_JWKS_FILE = "${dataDir}/google-jwks.json";
                # The server has no network: sussy-map-send-mail sends.
                MAIL_IN_SERVER = "0";
              } // pgEnv;
              serviceConfig = sandbox // {
                EnvironmentFile = cfg.environmentFile;
                ExecStart = lib.getExe cfg.package;
                Restart = "on-failure";
                RestartSec = 5;
                # No network at all: the socket comes in from systemd, and
                # Postgres is a Unix socket too.
                PrivateNetwork = true;
                IPAddressDeny = "any";
                RestrictAddressFamilies = [ "AF_UNIX" ];
              };
            };
          };
        };
    };
}
