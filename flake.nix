{
  description = "A Sussy Baka's Guide to Yale: a password-protected Yale map with shared nicknames and notes";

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
      # No npm dependencies, so this is just Node plus the source.
      #   sussy-map          the server (needs MAP_PASSWORD and DATA_DIR)
      #   sussy-map-import   copy the building data from map.yale.edu into DATA_DIR
      #   sussy-map-google-keys  save Google's sign-in keys into DATA_DIR
      packages = forAllSystems (pkgs: {
        default = pkgs.stdenvNoCC.mkDerivation {
          pname = "sussy-map";
          version = "1.0.0";
          src = pkgs.lib.fileset.toSource {
            root = ./.;
            fileset = pkgs.lib.fileset.unions [
              ./package.json
              ./server.js
              ./google.js
              ./public
              ./scripts
            ];
          };
          nativeBuildInputs = [ pkgs.makeWrapper ];
          installPhase = ''
            mkdir -p $out/share/sussy-map $out/bin
            cp -r package.json server.js google.js public scripts $out/share/sussy-map/
            makeWrapper ${pkgs.lib.getExe pkgs.nodejs} $out/bin/sussy-map \
              --add-flags $out/share/sussy-map/server.js
            makeWrapper ${pkgs.lib.getExe pkgs.nodejs} $out/bin/sussy-map-import \
              --add-flags $out/share/sussy-map/scripts/import-yale.mjs
            makeWrapper ${pkgs.lib.getExe pkgs.nodejs} $out/bin/sussy-map-google-keys \
              --add-flags $out/share/sussy-map/scripts/google-keys.mjs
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
      # download (sussy-map-import) and, with Yale sign-in on, an hourly download
      # of Google's public sign-in keys (sussy-map-google-keys) get network access.
      # Yale sign-in needs no back-channel to Google: Google posts a signed ID
      # token through the browser, and the server checks it against those keys.
      #
      # Nicknames and notes live in /var/lib/private/sussy-map/edits.json.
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
              type = lib.types.nullOr lib.types.str;
              default = null;
              example = "https://map.example.com";
              description = "Public address of the map. Yale sign-in sends people back to <url>/auth/google/callback.";
            };
            google.enable = lib.mkEnableOption ''
              Yale sign-in through Google. Put GOOGLE_CLIENT_ID=... in environmentFile.
              Turns on sussy-map-google-keys, which downloads Google's public keys hourly
              (the map itself still has no network)
            '';
            environmentFile = lib.mkOption {
              type = lib.types.str;
              default = "/var/lib/secrets/sussy-map.env";
              description = ''
                File with MAP_PASSWORD=... (and optionally SESSION_SECRET=...,
                GOOGLE_CLIENT_ID=... and ADMIN_EMAILS=...).
                If it doesn't exist, one is created with a random password; read it
                with `cat`, or replace the value and restart sussy-map.
              '';
            };
          };

          config = lib.mkIf cfg.enable {
            assertions = [
              {
                assertion = cfg.google.enable -> cfg.url != null;
                message = "services.sussy-map.google.enable needs services.sussy-map.url (e.g. \"https://map.example.com\").";
              }
            ];

            # Kept outside the repo, so the password is made on the server once.
            systemd.services.sussy-map-secret = {
              description = "Generate the sussy-map password";
              serviceConfig = {
                Type = "oneshot";
                RemainAfterExit = true;
              };
              script = ''
                if [ ! -f ${cfg.environmentFile} ]; then
                  install -d -m 700 "$(dirname ${cfg.environmentFile})"
                  umask 077
                  printf 'MAP_PASSWORD=%s\n' "$(${pkgs.openssl}/bin/openssl rand -base64 18)" > ${cfg.environmentFile}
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
            systemd.services.sussy-map-google-keys = lib.mkIf cfg.google.enable {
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
            systemd.timers.sussy-map-google-keys = lib.mkIf cfg.google.enable {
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
              ];
              wants = [ "sussy-map-import.service" ] ++ lib.optional cfg.google.enable "sussy-map-google-keys.service";
              after = [
                "sussy-map.socket"
                "sussy-map-secret.service"
                "sussy-map-import.service"
              ] ++ lib.optional cfg.google.enable "sussy-map-google-keys.service";
              environment = {
                DATA_DIR = dataDir;
                COOKIE_SECURE = "1";
                TRUST_PROXY = "1";
              } // lib.optionalAttrs (cfg.url != null) {
                PUBLIC_URL = cfg.url;
              } // lib.optionalAttrs cfg.google.enable {
                GOOGLE_JWKS_FILE = "${dataDir}/google-jwks.json";
              };
              serviceConfig = sandbox // {
                EnvironmentFile = cfg.environmentFile;
                ExecStart = lib.getExe cfg.package;
                Restart = "on-failure";
                RestartSec = 5;
                # No network at all: the socket comes in from systemd.
                PrivateNetwork = true;
                IPAddressDeny = "any";
                RestrictAddressFamilies = [ "AF_UNIX" ];
              };
            };
          };
        };
    };
}
