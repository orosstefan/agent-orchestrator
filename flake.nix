{
  description = "Orchestrator development shell";

  # The 26.05 Darwin branch supports both macOS architectures.
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/54a944dd593ecbb99207abbad072442e0c7fed09";

  outputs = { self, nixpkgs, ... }:
    let
      platforms = {
        aarch64-darwin = {
          beadsTarget = "darwin_arm64";
          herdrTarget = "macos-aarch64";
          pnpmTarget = "darwin-arm64";
          bd = "b08a9c15bff80c42235f32946f94a6566a7d90944fe8afe45f3fd2f350596cdb";
          pnpm = "52bb314bf0d48928fc15126ccce42aa199275e29018bef112a04ae8acdcaaf14";
          herdr = "fb77c2232a05a8035421382c894392f4174e4e38a18e48af3dd0290157c3a7e2";
        };
        x86_64-darwin = {
          beadsTarget = "darwin_amd64";
          herdrTarget = "macos-x86_64";
          pnpmTarget = "darwin-x64";
          bd = "05e713a2da8eeaba40b924184735d9a34d2da8669e4d3ac50cc716605ba10640";
          pnpm = "9655877c63f33bbb64508871e443fc05a5e4a87641c1becd83a45717a4b15d90";
          herdr = "5fb0a908ec7f6745e3e245738b06bfad56c46391c391ab3c0955fbead01f1369";
        };
        aarch64-linux = {
          beadsTarget = "linux_arm64";
          herdrTarget = "linux-aarch64";
          pnpmTarget = "linux-arm64";
          bd = "f4ee6eb3ec79bb2d7eb9d717c73efbcb6fa763cc70f726b4d055b72afdd68ad5";
          pnpm = "dd03f7616625ff8f13d952f641f0864a2300d73d0a751a682737615bd9f9a7a2";
          herdr = "17d7536f2da50859523680ef279dffcac8e4a235f4e46fe8da6c2ec44141897c";
        };
        x86_64-linux = {
          beadsTarget = "linux_amd64";
          herdrTarget = "linux-x86_64";
          pnpmTarget = "linux-x64";
          bd = "175c26904bde3ff9168d2282ff6b56f17b17f60c22fa5acb3dacc9fb3465303a";
          pnpm = "b515e29f2ac1adc0fbe63173414a6682827baff24f17e7ad3476821bdef236ac";
          herdr = "14d9e8bc8b4a9e0118d77c32266f76d461f09b40342eb23752960bd89f59929d";
        };
      };
      perSystem = nixpkgs.lib.mapAttrs (system: platform:
        let
          pkgs = import nixpkgs { inherit system; };
          linux = pkgs.stdenv.hostPlatform.isLinux;
          releaseTool = { pname, version, repository, filename, files ? ''
            install -Dm755 ${pname} "$out/bin/${pname}"
          '' }:
            pkgs.stdenvNoCC.mkDerivation {
              inherit pname version;
              src = pkgs.fetchurl {
                url = "https://github.com/${repository}/releases/download/v${version}/${filename}";
                sha256 = platform.${pname};
              };
              sourceRoot = ".";
              nativeBuildInputs = [ pkgs.makeWrapper ] ++ pkgs.lib.optional linux pkgs.autoPatchelfHook;
              buildInputs = pkgs.lib.optional linux pkgs.stdenv.cc.cc.lib;
              dontStrip = true;
              installPhase = ''
                runHook preInstall
                ${files}
                runHook postInstall
              '';
            };
          bd = releaseTool rec {
            pname = "bd";
            version = "1.3.4";
            repository = "gastownhall/beads";
            filename = "beads_${version}_${platform.beadsTarget}.tar.gz";
          };
          pnpm = releaseTool {
            pname = "pnpm";
            version = "12.23.0";
            repository = "pnpm/pnpm";
            filename = "pnpm-${platform.pnpmTarget}.tar.gz";
            files = ''
              install -Dm755 pnpm "$out/lib/pnpm/pnpm"
              cp -a dist "$out/lib/pnpm/"
              makeWrapper "$out/lib/pnpm/pnpm" "$out/bin/pnpm"
            '';
          };
          herdr = pkgs.stdenvNoCC.mkDerivation rec {
            pname = "herdr";
            version = "0.9.5";
            src = pkgs.fetchurl {
              url = "https://github.com/herdrdev/herdr/releases/download/v${version}/herdr-${platform.herdrTarget}";
              sha256 = platform.herdr;
            };
            dontUnpack = true;
            nativeBuildInputs = pkgs.lib.optional linux pkgs.autoPatchelfHook;
            buildInputs = pkgs.lib.optional linux pkgs.stdenv.cc.cc.lib;
            dontStrip = true;
            installPhase = ''
              runHook preInstall
              install -Dm755 "$src" "$out/bin/herdr"
              runHook postInstall
            '';
          };
          ctrl = pkgs.writeShellScriptBin "ctrl" ''
            exec ${pkgs.nodejs_26}/bin/node "$CTRL_ROOT/src/cli.ts" "$@"
          '';
          lib = pkgs.lib;
          # What a run executes on: the orchestrator at this commit, with its dependencies, the runner's
          # Worker built, and a ctrl that has the tools it calls on its PATH. Tabs and `ctrl host`
          # verbs run it directly; it never enters this flake's dev shell and reads no CTRL_ROOT.
          # Tests and evals stay out.
          runtimeSource = lib.fileset.toSource {
            root = ./.;
            fileset = lib.fileset.difference
              (lib.fileset.unions [
                ./package.json ./pnpm-lock.yaml ./pnpm-workspace.yaml ./nx.json ./tsconfig.json
                ./src ./scripts/set-secret.sh ./apps ./packages
              ])
              (lib.fileset.unions [
                (lib.fileset.maybeMissing ./apps/runner/dist)
                (lib.fileset.fileFilter (file: lib.hasSuffix ".test.ts" file.name) ./.)
                ./apps/runner/tests ./apps/runner/evals ./apps/runner/sandbox/tests
                ./packages/mux/tests ./packages/run-protocol/tests
              ]);
          };
          runtime = pkgs.stdenv.mkDerivation (finalAttrs: {
            pname = "orchestrator-runtime";
            version = self.shortRev or self.dirtyShortRev or "dev";
            src = runtimeSource;
            nativeBuildInputs = [ pkgs.nodejs_26 pkgs.pnpm_12 pkgs.pnpmConfigHook pkgs.makeWrapper ];
            # The hash of the pnpm store for pnpm-lock.yaml, the same on every system: a stale one
            # fails ctrl check, which prints the right one.
            pnpmDeps = pkgs.fetchPnpmDeps {
              # A fixed name: the store is fetched once for a lockfile, not again for each commit.
              inherit (finalAttrs) pname src;
              version = "deps";
              pnpm = pkgs.pnpm_12;
              fetcherVersion = 5;
              hash = "sha256-UKfWbYROr2oyGZ0FQxzcgIglFTa3PabRSD+eww5w/2M=";
            };
            buildPhase = ''
              runHook preBuild
              # Install scripts were skipped: put workerd's own binary in place, as its install does.
              (cd apps/runner/node_modules/workerd && node install.js)
              (cd apps/runner && node_modules/.bin/esbuild src/worker.ts --bundle --format=esm \
                --platform=neutral --target=esnext '--external:cloudflare:*' '--external:node:*' \
                --main-fields=browser,module,main --outfile=dist/worker.js)
              runHook postBuild
            '';
            installPhase = ''
              runHook preInstall
              mkdir -p "$out/lib"
              cp -a . "$out/lib/orchestrator"
              makeWrapper ${pkgs.nodejs_26}/bin/node "$out/bin/ctrl" \
                --add-flags "$out/lib/orchestrator/src/cli.ts" \
                --set DO_NOT_TRACK 1 \
                --run 'export SOPS_AGE_KEY_FILE="''${SOPS_AGE_KEY_FILE:-$HOME/.config/sops/age/keys.txt}"' \
                --prefix PATH : ${lib.makeBinPath [ pkgs.nodejs_26 pnpm pkgs.git herdr pkgs.sops pkgs.age pkgs.bash pkgs.coreutils ]}
              runHook postInstall
            '';
            dontFixup = true;
          });
        in {
          inherit runtime;
          shell = pkgs.mkShell {
            packages = [ pkgs.nodejs_26 pnpm pkgs.git bd herdr ctrl pkgs.sops pkgs.age pkgs.openssl pkgs.git-filter-repo pkgs.gitleaks ];
            shellHook = ''
              # The orchestrator checkout: CTRL_ROOT when the caller sets it, else the current repository.
              # The shell only works from the orchestrator, so anything else is an error, not a guess.
              export CTRL_ROOT="''${CTRL_ROOT:-$(git rev-parse --show-toplevel 2>/dev/null)}"
              if ! grep -qs 'Orchestrator development shell' "$CTRL_ROOT/flake.nix"; then
                echo "nix develop: run it from the orchestrator checkout or set CTRL_ROOT to it." >&2
                exit 1
              fi
              # The runner's age key lives outside the checkout, at the same path on macOS and Linux.
              export SOPS_AGE_KEY_FILE="''${SOPS_AGE_KEY_FILE:-$HOME/.config/sops/age/keys.txt}"
              # Opt out of usage metrics in tools that honor DO_NOT_TRACK, including Beads.
              export DO_NOT_TRACK=1
              export PATH="$CTRL_ROOT/node_modules/.bin:$PATH"
              (
                cd "$CTRL_ROOT"
                # Only a checkout gets the commit-msg hook and a local issue database; a run's
                # release folder is an export, not a git repository.
                checkout=
                git rev-parse --is-inside-work-tree >/dev/null 2>&1 && checkout=1
                # Enable the commit-msg hook in every checkout.
                if [ -n "$checkout" ] && [ "$(git config --local core.hooksPath)" != .githooks ]; then
                  git config --local core.hooksPath .githooks
                fi
                # Install JavaScript dependencies when the lockfile or manifests change.
                stamp="$(cat pnpm-lock.yaml pnpm-workspace.yaml package.json apps/*/package.json apps/*/*/package.json packages/*/package.json | sha256sum | cut -d' ' -f1)"
                if [ "$(cat node_modules/.ctrl-install-stamp 2>/dev/null)" != "$stamp" ]; then
                  pnpm install --frozen-lockfile >&2 && printf '%s\n' "$stamp" > node_modules/.ctrl-install-stamp
                fi
                # Create this checkout's local issue database from the committed store config.
                if [ -n "$checkout" ] && [ -f .beads/metadata.json ] && [ ! -d .beads/embeddeddolt ]; then
                  chmod 700 .beads && bd bootstrap --yes >&2
                fi
              )
            '';
          };
        }) platforms;
    in {
      devShells = nixpkgs.lib.mapAttrs (_: tools: { default = tools.shell; }) perSystem;

      packages = nixpkgs.lib.mapAttrs (system: tools: {
        # Installed once per machine with nix profile add; see the README.
        direnv = nixpkgs.legacyPackages.${system}.direnv;
        runtime = tools.runtime;
      }) perSystem;
    };
}
