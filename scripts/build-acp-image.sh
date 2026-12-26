#!/usr/bin/env bash
# Build on the sandbox Docker host. Never copy a user's CLI, HOME or tokens.
set -euo pipefail
cd -- "$(dirname -- "$0")"
revision=$(sha256sum acp-versions.json | cut -c1-32)
volume="toolplane-acp-$revision"
image="toolplane-acp:$revision"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/root/bin"
cp acp-versions.json "$work/root/"
version() {
  node -p 'require("./acp-versions.json")[process.argv[1]]' "$1"
}
fetch() {
  local url=$1 digest=$2 file=$3
  curl --proto '=https' --proto-redir '=https' --fail --location --silent --show-error --output "$file" "$url"
  if [[ $digest == sha512-* ]]; then
    [[ "sha512-$(openssl dgst -sha512 -binary "$file" | openssl base64 -A)" == "$digest" ]] || { echo "Integrity mismatch: $url" >&2; exit 1; }
  else
    printf '%s  %s\n' "$digest" "$file" | sha256sum --check --status || { echo "Integrity mismatch: $url" >&2; exit 1; }
  fi
}
case $(docker version --format '{{.Server.Arch}}') in
  amd64)
    arch=x64
    agy_arch=x64
    omp_sha=91383cac9bee60ff5c4c8434a4121766828c4b1e2639c5ef4e0a85637c6a725a
    claude_sha=2822464cf5d98510b2e46c8dee2586e0947236dc78f5e28d3cd47ea698a2327f
    codex_sha=sha512-J4NDVus5omTCK+onN+a8KFUcXmP2ddc3FB/FPikrGQfIU5eJyMZ/5gu5bvp49+9pbbvx2YwO6VDMqmT+arcyQg==
    agy_sha=5d27b2b25f8a142815bf412d9a0bbde5e0cba4839f04616e6032f142b190736a
    ;;
  arm64)
    arch=arm64
    agy_arch=arm
    omp_sha=443d295404a20375635343310c8d74aa1edb95f807e10b70ff26416da48a2432
    claude_sha=f6df703241e91656c9283fe3acfed5fcbd9137d419cf3e939e3f500356915972
    codex_sha=sha512-8biBqj5XLrjfB1PKB5/WlZjKUGhQ8koRBVi5CIRwg97ZXlcd039vizJ3gOfr/3z/0sUaI+9Rx8GVEtS+fsQ5sA==
    agy_sha=857296f25ea145a2f435690a67bb9b5ffabcf1d6d9841be3d03a3a0cd0b25a69
    ;;
  *) echo 'ACP requires Linux amd64 or arm64' >&2; exit 1 ;;
esac
bin="$work/root/bin"
fetch "https://github.com/can1357/oh-my-pi/releases/download/v$(version omp)/omp-linux-$arch" "$omp_sha" "$bin/omp"
fetch "https://github.com/agentclientprotocol/claude-agent-acp/releases/download/v$(version claude-code)/claude-agent-acp-linux-$arch.tar.gz" "$claude_sha" "$work/claude.tgz"
fetch "https://storage.googleapis.com/antigravity-public/antigravity-cli/$(version antigravity)-5702762789470208/linux-$agy_arch/cli_linux_$arch.tar.gz" "$agy_sha" "$work/agy.tgz"
fetch "https://registry.npmjs.org/@agentclientprotocol/codex-acp/-/codex-acp-$(version codex).tgz" 'sha512-OXeyd7mG8ZOIGGiW+ZwoW6G6Exm1VC/+UH9gVGKa/PwH50fY4e3zTCccPgpFhYVDs1CbfC7cJIQTdE+M0FyPNg==' "$work/adapter.tgz"
fetch "https://registry.npmjs.org/@openai/codex/-/codex-0.180.0-linux-$arch.tgz" "$codex_sha" "$work/codex.tgz"
for engine in claude agy codex; do
  mkdir "$work/$engine"
  tar -xzf "$work/$engine.tgz" -C "$work/$engine" --no-same-owner
done
install -m 0555 "$(find "$work/agy" -type f -name antigravity)" "$bin/agy"
for exe in claude claude-agent-acp; do
  install -m 0555 "$(find "$work/claude" -type f -name "$exe")" "$bin/$exe"
done
# Keep Codex's bundled sandbox helpers alongside its binary. The adapter tarball
# is a single self-contained Node bundle when CODEX_PATH is explicitly supplied.
cp -a "$work"/codex/package/vendor/* "$work/root/codex"
ln -s ../codex/bin/codex "$bin/codex"
tar -xOzf "$work/adapter.tgz" package/dist/index.js > "$bin/codex-acp.mjs"
ln -s codex-acp.mjs "$bin/codex-acp"
chmod 0555 "$bin/omp" "$bin/codex-acp.mjs"
(
  cd "$work/root"
  find . \( -type f -o -type l \) -print0 | sort -z | xargs -0 sha256sum > ../checksums
)
docker build --network none -t "$image" -f - "$work/root" <<'DOCKERFILE'
FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c
COPY . /opt/toolplane/acp/
WORKDIR /opt/toolplane/acp
ENV PATH=/opt/toolplane/acp/bin:$PATH CODEX_PATH=/opt/toolplane/acp/bin/codex HOME=/tmp
RUN omp --version && claude-agent-acp --version && codex-acp --version && agy --version
DOCKERFILE
# Docker populates a fresh volume from the image on first mount. An existing
# volume must match every pinned byte, never repair a live mount in place.
docker volume create --label "toolplane.acp=$revision" "$volume" >/dev/null
docker run --rm -i --runtime runsc --cap-drop ALL --network none --security-opt no-new-privileges \
  --mount "type=volume,source=$volume,target=/opt/toolplane/acp,readonly" "$image" \
  sha256sum --check --strict --quiet - < "$work/checksums"
mkdir "$work/smoke"
cp acp-{session,mcp,smoke}.mjs acp-versions.json "$work/smoke/"
for engine in omp claude-code codex antigravity; do
  docker run --rm --runtime runsc --cap-drop ALL --network none --security-opt no-new-privileges \
    --cpus 2 --memory 1g --pids-limit 256 --volume /workspace \
    --mount "type=volume,source=$volume,target=/opt/toolplane/acp,readonly" \
    --mount "type=bind,source=$work/smoke,target=/checks,readonly" \
    "$image" node /checks/acp-smoke.mjs "$engine"
done
printf '%s\n' "$volume"
