#!/usr/bin/env bash
# The installer and the `agentdesign` command as a person runs them, on a machine to throw away: it
# installs system packages, an AppArmor profile and a systemd service. CI runs it (`install` in
# `ci.yml`), after `bun run release 0.0.1`. As a user who has `sudo` with no password.
#   scripts/smoke-install.sh <folder of the release>
set -euo pipefail

release="$(realpath "$1")"
work="$(mktemp -d)"
step() { printf '\n== %s\n' "$1"; }
die() { printf 'FAILED: %s\n' "$1" >&2; exit 1; }

step "A mirror with two releases, 0.0.1 and 0.0.2"
arch=x64; [ "$(uname -m)" = x86_64 ] || arch=arm64
archive="agentdesign-linux-$arch.tar.gz"
mkdir -p "$work/mirror/download/v0.0.1" "$work/mirror/latest/download" "$work/next"
cp "$release"/* "$work/mirror/download/v0.0.1/"
tar -xzf "$release/$archive" -C "$work/next"
echo 0.0.2 >"$work/next/agentdesign-linux-$arch/VERSION"
tar -czf "$work/mirror/latest/download/$archive" -C "$work/next" "agentdesign-linux-$arch"
cp "$release/install.sh" "$work/mirror/latest/download/"
(cd "$work/mirror/latest/download" && sha256sum "$archive" >SHA256SUMS)
python3 -m http.server 8099 --bind 127.0.0.1 --directory "$work/mirror" >"$work/mirror.log" 2>&1 &
mirror=$!
trap 'kill $mirror; rm -rf "$work"' EXIT
export AGENTDESIGN_RELEASES_URL=http://127.0.0.1:8099
curl -fsS --retry 10 --retry-connrefused --retry-delay 1 "$AGENTDESIGN_RELEASES_URL/" >/dev/null

step "A damaged archive is refused, and nothing is installed"
mkdir -p "$work/mirror/download/v0.0.9"
cp "$work/mirror/download/v0.0.1/SHA256SUMS" "$work/mirror/download/v0.0.9/"
echo damaged >"$work/mirror/download/v0.0.9/$archive"
if AGENTDESIGN_VERSION=0.0.9 sh "$release/install.sh"; then die "it was installed"; fi
[ ! -e "$HOME/.agentdesign/current" ] || die "something is installed"
[ -z "$(ls -A "$HOME/.agentdesign/versions")" ] || die "something is left"

step "Install 0.0.1"
curl -fsSL "$AGENTDESIGN_RELEASES_URL/latest/download/install.sh" | AGENTDESIGN_VERSION=0.0.1 sh
export PATH="$HOME/.local/bin:$PATH"
[ "$(agentdesign --version)" = 0.0.1 ] || die "not 0.0.1"

step "The browser"
agentdesign setup-browser

step "Up"
url=http://127.0.0.1:7431
agentdesign up --url "$url" | tee "$work/up"
person="$(grep -oE 'od_person_[A-Za-z0-9_-]{43}' "$work/up")"
agentdesign status

step "The person signs in, and an agent draws and looks"
code="$(curl -s -o /dev/null -w '%{http_code}' -H "Origin: $url" --json "{\"token\":\"$person\"}" "$url/auth/session")"
[ "$code" = 200 ] || die "signing in answered $code"
agentdesign invite claude --agent | tee "$work/agent"
agent="$(grep -oE 'od_agent_[A-Za-z0-9_-]{43}' "$work/agent" | head -1)"
mcp="$(grep -oE "$url/projects/[0-9a-f]+/mcp" "$work/agent" | head -1)"
call() {
  curl -fsS "$mcp" -H "Authorization: Bearer $agent" -H 'Accept: application/json, text/event-stream' \
    --json "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"$1\",\"arguments\":$2}}"
}
call create_file '{"name":"card"}' >"$work/file"
page="$(grep -oE 'pageId\\*": *\\*"[^"\\]+' "$work/file" | head -1 | grep -oE '[^"]+$')"
call create_artboard "{\"pageId\":\"$page\",\"name\":\"A\",\"width\":90,\"height\":90}" >"$work/artboard"
node="$(grep -oE 'nodeId\\*": *\\*"[^"\\]+' "$work/artboard" | head -1 | grep -oE '[^"]+$')"
call screenshot "{\"nodeId\":\"$node\"}" >"$work/shot"
grep -q '"type":"image"' "$work/shot" || die "no screenshot: $(head -c 600 "$work/shot")"
[ -f "$HOME/designs/card.opendesign" ] || die "the design is not in ~/designs"

step "Up again changes no access"
agentdesign up | tee "$work/again"
if grep -q od_person_ "$work/again"; then die "a second token was given"; fi

step "Update to 0.0.2, and back"
agentdesign update
[ "$(agentdesign --version)" = 0.0.2 ] || die "not 0.0.2"
agentdesign status
agentdesign update 0.0.1
[ "$(agentdesign --version)" = 0.0.1 ] || die "not 0.0.1 again"
call list_files '{}' | grep -q card || die "the design or the access is gone"

step "Uninstall: the designs and the accesses stay"
agentdesign uninstall
if curl -s "$url" >/dev/null; then die "it still answers"; fi
[ ! -L "$HOME/.local/bin/agentdesign" ] || die "the command is still there"
[ ! -e "$HOME/.agentdesign/versions" ] || die "the versions are still there"
[ -f "$HOME/designs/card.opendesign" ] && [ -f "$HOME/.agentdesign/data/access.sqlite" ] || die "the work is gone"

printf '\nAll passed.\n'
