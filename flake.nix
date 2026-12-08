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
      packages = forAllSystems (pkgs: {
        default = pkgs.stdenvNoCC.mkDerivation {
          pname = "sussy-map";
          version = "1.0.0";
          src = pkgs.lib.fileset.toSource {
            root = ./.;
            fileset = pkgs.lib.fileset.unions [
              ./package.json
              ./server.js
              ./public
              ./scripts
            ];
          };
          nativeBuildInputs = [ pkgs.makeWrapper ];
          installPhase = ''
            mkdir -p $out/share/sussy-map $out/bin
            cp -r package.json server.js public scripts $out/share/sussy-map/
            makeWrapper ${pkgs.lib.getExe pkgs.nodejs} $out/bin/sussy-map \
              --add-flags $out/share/sussy-map/server.js
            makeWrapper ${pkgs.lib.getExe pkgs.nodejs} $out/bin/sussy-map-import \
              --add-flags $out/share/sussy-map/scripts/import-yale.mjs
          '';
          meta.mainProgram = "sussy-map";
        };
      });

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell { packages = [ pkgs.nodejs ]; };
      });

      # Runs the map on 127.0.0.1 for a reverse proxy to put on a domain.
      # Nicknames and notes live in /var/lib/sussy-map/edits.json; the building
      # data is downloaded into the same folder on first start.
      nixosModules.default =
        {
          config,
          lib,
          pkgs,
          ...
        }:
        let
          cfg = config.services.sussy-map;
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
            port = lib.mkOption {
              type = lib.types.port;
              default = 3917;
              description = "Port to listen on, on 127.0.0.1 only.";
            };
            environmentFile = lib.mkOption {
              type = lib.types.str;
              default = "/var/lib/secrets/sussy-map.env";
              description = ''
                File with MAP_PASSWORD=... (and optionally SESSION_SECRET=...).
                If it doesn't exist, one is created with a random password; read it
                with `cat`, or replace the value and restart sussy-map.
              '';
            };
          };

          config = lib.mkIf cfg.enable {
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

            systemd.services.sussy-map = {
              description = "A Sussy Baka's Guide to Yale";
              wantedBy = [ "multi-user.target" ];
              requires = [ "sussy-map-secret.service" ];
              after = [
                "sussy-map-secret.service"
                "network-online.target"
              ];
              wants = [ "network-online.target" ];
              environment = {
                HOST = "127.0.0.1";
                PORT = toString cfg.port;
                DATA_DIR = "/var/lib/sussy-map";
                COOKIE_SECURE = "1";
                TRUST_PROXY = "1";
              };
              serviceConfig = {
                EnvironmentFile = cfg.environmentFile;
                # Download the buildings the first time; refresh later with
                #   systemctl stop sussy-map && rm /var/lib/sussy-map/buildings.json && systemctl start sussy-map
                ExecStartPre = pkgs.writeShellScript "sussy-map-import-once" ''
                  [ -s "$DATA_DIR/buildings.json" ] || ${cfg.package}/bin/sussy-map-import
                '';
                ExecStart = lib.getExe cfg.package;
                Restart = "on-failure";
                RestartSec = 5;

                DynamicUser = true;
                StateDirectory = "sussy-map";
                StateDirectoryMode = "0700";
                UMask = "0077";
                NoNewPrivileges = true;
                PrivateTmp = true;
                PrivateDevices = true;
                ProtectSystem = "strict";
                ProtectHome = true;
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
                RestrictAddressFamilies = [
                  "AF_INET"
                  "AF_INET6"
                  "AF_UNIX"
                ];
                SystemCallArchitectures = "native";
                CapabilityBoundingSet = "";
              };
            };
          };
        };
    };
}
