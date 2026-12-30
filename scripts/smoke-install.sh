#!/usr/bin/env bash
# The installer and the `agentdesign` command as a person runs them, on a machine to throw away: it
# installs system packages, an AppArmor profile and a systemd service. CI runs it (`install` in
# `ci.yml`), after `bun run release 0.0.1`. As a user who has `sudo` with no password, and `bun`.
#   scripts/smoke-install.sh <folder of the release>
set -euo pipefail

release="$(realpath "$1")"
root="$(realpath "$(dirname "$0")/..")"
guide="$root/docs/remote-access.md"
work="$(mktemp -d)"
step() { printf '\n== %s\n' "$1"; }
die() { printf 'FAILED: %s\n' "$1" >&2; exit 1; }

# The first block of commands of the guide that has $1, as it is.
block() {
  awk -v has="$1" '/^ *```/ { if (index(block, has)) { printf "%s", block; exit } block = ""; next } { block = block $0 "\n" }' "$guide"
}

step "A mirror with four releases: 0.0.1, 0.0.2, and two that touch the accesses, then do not start"
arch=x64; [ "$(uname -m)" = x86_64 ] || arch=arm64
name="agentdesign-linux-$arch"
archive="$name.tar.gz"
publish() { # <version>, from $work/next
  local to="$work/mirror/download/v$1"
  mkdir -p "$to"
  echo "$1" >"$work/next/$name/VERSION"
  sed -i "s/\"$built\"/\"$1\"/g" "$work/next/$name"/*.mjs
  built="$1"
  tar -C "$work/next" -c "$name" | gzip -1 >"$to/$archive"
  cp "$release/install.sh" "$to/"
  (cd "$to" && sha256sum "$archive" install.sh >SHA256SUMS)
}
latest() { mkdir -p "$work/mirror/latest"; ln -sfn "../download/v$1" "$work/mirror/latest/download"; }
mkdir -p "$work/mirror/download/v0.0.1" "$work/next"
cp "$release"/* "$work/mirror/download/v0.0.1/"
tar -xzf "$release/$archive" -C "$work/next"
built=0.0.1
[ "$(cat "$work/next/$name/VERSION")" = "$built" ] || die "the release is not $built"
publish 0.0.2
# Started with `--remote <data folder>`. 0.0.3 adds to the accesses what 0.0.2 leaves alone; 0.0.4 changes
# them into what it cannot read.
breaks() {
  printf 'import { DatabaseSync } from "node:sqlite";\nnew DatabaseSync(`${process.argv[3]}/access.sqlite`).exec("%s");\nthrow new Error("broken on purpose");\n' "$1" >"$work/next/$name/serve.mjs"
}
breaks "CREATE TABLE IF NOT EXISTS later (id TEXT)"
publish 0.0.3
breaks "PRAGMA user_version = 2"
publish 0.0.4
latest 0.0.1
python3 -m http.server 8099 --bind 127.0.0.1 --directory "$work/mirror" >"$work/mirror.log" 2>&1 &
mirror=$!
trap 'kill $mirror 2>/dev/null || true; rm -rf "$work"' EXIT
export AGENTDESIGN_RELEASES_URL=http://127.0.0.1:8099
curl -fsS --retry 10 --retry-connrefused --retry-delay 1 "$AGENTDESIGN_RELEASES_URL/" >/dev/null

step "What a published release is looked at with, on this mirror: every file, then an install in a clean home"
bun "$root/scripts/verify-release.ts" 0.0.1 --install "--releases=$AGENTDESIGN_RELEASES_URL"

step "A damaged archive is refused, and nothing is installed"
mkdir -p "$work/mirror/download/v0.0.9"
cp "$work/mirror/download/v0.0.1/SHA256SUMS" "$work/mirror/download/v0.0.9/"
echo damaged >"$work/mirror/download/v0.0.9/$archive"
if AGENTDESIGN_VERSION=0.0.9 sh "$release/install.sh"; then die "it was installed"; fi
[ ! -e "$HOME/.agentdesign/current" ] || die "something is installed"
[ -z "$(ls -A "$HOME/.agentdesign/versions")" ] || die "something is left"

step "The commands of the guide, as they are, in a shell that never heard of agentdesign"
url=http://127.0.0.1:7431
block 'sh install-agentdesign.sh' |
  sed -e "s#https://github.com/[^ ]*/releases/#$AGENTDESIGN_RELEASES_URL/#" -e '/tailscale set/d' \
    -e "s#^  agentdesign up\$#  agentdesign up --url $url#" >"$work/guide"
cat "$work/guide"
grep -q '^  agentdesign setup-browser &&$' "$work/guide" && grep -q "^  agentdesign up --url $url\$" "$work/guide" || die "the guide has other commands now"
as_guided() { (cd "$work" && env PATH=/usr/local/bin:/usr/bin:/bin bash "$1"); }
# A download that fails stops there, and says so: nothing after it runs.
sed 's#/latest/#/none/#' "$work/guide" >"$work/none"
if as_guided "$work/none" >"$work/none.log" 2>&1; then die "a download that failed was not said"; fi
cat "$work/none.log"
grep -q 404 "$work/none.log" && [ "$(wc -l <"$work/none.log")" = 1 ] || die "something ran after a download that failed"
as_guided "$work/guide" | tee "$work/up"
export PATH="$HOME/.local/bin:$PATH"
[ "$(agentdesign --version)" = 0.0.1 ] || die "not 0.0.1"
agentdesign status | tee "$work/status"
grep -q 'ok  Designs open and save' "$work/status" && grep -q 'ok  Visual checks' "$work/status" || die "status does not tell them apart"
agentdesign status --json | tee "$work/status.json"
grep -q '^  "result": "ok"' "$work/status.json" || die "status --json does not say that all is well"
if grep -qF -e "$url" -e "$HOME" "$work/status.json"; then die "status --json says which machine it is"; fi
link="$(grep -oE "$url/projects/[0-9a-f]+#code=[0-9A-Z-]+" "$work/up")"
agentdesign status

step "The person signs in, and an agent draws and looks"
sign_in() { # <attempt>
  curl -s -o /dev/null -w '%{http_code}' -H "Origin: $url" \
    --json "{\"code\":\"${link#*#code=}\",\"attempt\":\"$1\"}" "$url/auth/session"
}
one="$(printf 'a%.0s' $(seq 43))"
[ "$(sign_in "$one")" = 200 ] || die "the code of \`up\` signs no one in"
[ "$(sign_in "$one")" = 200 ] || die "the same browser is refused what it was given"
[ "$(sign_in "${one}b")" = 401 ] || die "the code works twice"
agentdesign invite claude --agent | tee "$work/agent"
agent="$(grep -oE 'od_agent_[A-Za-z0-9_-]{43}' "$work/agent" | head -1)"
mcp="$(grep -oE "$url/mcp" "$work/agent" | head -1)"
project="$(grep -oE "$url/projects/[0-9a-f]+" "$work/up" | head -1 | grep -oE '[0-9a-f]+$')"
call() {
  curl -fsS "$mcp" -H "Authorization: Bearer $agent" -H 'Accept: application/json, text/event-stream' \
    --json "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"$1\",\"arguments\":$2}}"
}
call create_file "{\"project\":\"$project\",\"name\":\"card\"}" >"$work/file"
file="$(grep -oE 'opendesign://[^"\\]+' "$work/file" | head -1)"
page="$(grep -oE 'pageId\\*": *\\*"[^"\\]+' "$work/file" | head -1 | grep -oE '[^"]+$')"
call create_artboard "{\"file\":\"$file\",\"pageId\":\"$page\",\"name\":\"A\",\"width\":90,\"height\":90}" >"$work/artboard"
node="$(grep -oE 'nodeId\\*": *\\*"[^"\\]+' "$work/artboard" | head -1 | grep -oE '[^"]+$')"
call screenshot "{\"file\":\"$file\",\"nodeId\":\"$node\"}" >"$work/shot"
grep -q '"type":"image"' "$work/shot" || die "no screenshot: $(head -c 600 "$work/shot")"
[ -f "$HOME/designs/card.opendesign" ] || die "the design is not in ~/designs"
call get_document_info "{\"file\":\"$file\"}" | grep -q 'appVersion\\*": *\\*"0\.0\.1' || die "the server says another version than its command"

step "Another project, out of ~/designs, with an image and a comment, and accesses that end"
mkdir -p "$HOME/shop"
curl -fsS "$url/projects/$project/images" -H "Authorization: Bearer $agent" --data-binary @"$root/packages/core/tests/fixtures/images/photo.png" >"$work/image"
src="$(jq -r .src "$work/image")"
call insert_html "{\"file\":\"$file\",\"parent\":\"$node\",\"html\":\"<img src='$src' style='width: 9px; height: 9px'>\"}" >/dev/null
jq --arg node "$node" '.comments = {"9-seed": {node: $node, text: "Is this the right photo?", author: {kind: "human"}, time: "2026-01-01T00:00:00.000Z", resolved: false, replies: {}}}' \
  "$HOME/designs/card.opendesign" >"$HOME/shop/card.opendesign"
agentdesign access project add Shop "$HOME/shop"
token_for() { agentdesign invite "$1" --agent --project "$2" | grep -oE 'od_agent_[A-Za-z0-9_-]{43}' | head -1; }
token_id() { agentdesign access list | grep -A9 "Agent $1 " | grep -oE 'token [0-9a-f]{16}' | head -1 | cut -d' ' -f2; }
answers() { # <token>, <project>: the status of the MCP, or that the project is refused
  local said
  said="$(curl -s -w '\n%{http_code}' "$mcp" -H "Authorization: Bearer $1" -H 'Accept: application/json, text/event-stream' \
    --json "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"list_files\",\"arguments\":{\"project\":\"$2\"}}}")"
  case "$said" in *'"isError":true'*) echo refused ;; *) echo "${said##*$'\n'}" ;; esac
}
shop="$(agentdesign access list | grep -oE 'Shop \([0-9a-f]+' | head -1 | cut -d'(' -f2)"
shopper="$(token_for shopper Shop)"
gone="$(token_for gone Shop)"
agentdesign access revoke "$(token_id gone)"
later="$(token_for later Shop)"
all_is_well() {
  [ "$(answers "$shopper" "$shop")" = 200 ] || die "an access is gone"
  [ "$(answers "$gone" "$shop")" = 401 ] || die "what was revoked is back"
  call list_files '{}' | grep -q card || die "the design or the access is gone"
  grep -q 'the right photo' "$HOME/shop/card.opendesign" || die "the comment is gone"
  (cd "$HOME" && sha256sum designs/card.opendesign shop/card.opendesign .agentdesign/data/projects/*/assets/"${src#asset://}") | diff "$work/sums" - || die "the work changed"
}
(cd "$HOME" && sha256sum designs/card.opendesign shop/card.opendesign .agentdesign/data/projects/*/assets/"${src#asset://}") >"$work/sums"
all_is_well

step "A backup, as the guide has it"
# With the other project in its place, as the guide says for one out of ~/designs.
block 'tar -czf' | sed 's/data designs)/data designs shop)/' >"$work/backup"
grep -q 'designs shop)' "$work/backup" || die "the backup of the guide has no place for another project"
cat "$work/backup"
bash -eu "$work/backup"
curl -fsS --retry 10 --retry-connrefused --retry-delay 1 "$url" >/dev/null
all_is_well
# After it: the backup lets this one in.
agentdesign access revoke "$(token_id later)"

step "Up again changes no access"
agentdesign up | tee "$work/again"
if grep -q '#code=' "$work/again"; then die "a second code was given"; fi

step "Update to 0.0.2, not to 0.0.3, and back"
latest 0.0.2
agentdesign update
[ "$(agentdesign --version)" = 0.0.2 ] || die "not 0.0.2"
agentdesign status
all_is_well
if agentdesign update 0.0.3; then die "a broken version was kept"; fi
[ "$(agentdesign --version)" = 0.0.2 ] || die "it did not go back to 0.0.2"
agentdesign status
all_is_well
[ "$(answers "$later" "$shop")" = 401 ] || die "what was revoked is back"

step "0.0.4 leaves accesses that 0.0.2 cannot read: nothing is served"
agentdesign access list >"$HOME/access-now.txt"
if agentdesign update 0.0.4 2>&1 | tee "$work/stuck"; then die "a broken version was kept"; fi
grep -q '0.0.2 does not read what it wrote' "$work/stuck" && grep -q 'put-a-backup-back' "$work/stuck" || die "it does not say how to go on"
sleep 4 # Longer than systemd waits before it starts one again.
if curl -s "$url" >/dev/null; then die "it still answers"; fi

step "The backup is put back, as the guide has it, and what was revoked since is revoked again first"
block 'to=$(agentdesign --version)' | sed -e 's/to=\$(.*/to=0.0.2/' -e '/access-now/d' >"$work/restore"
block 'mkdir ~/before-restore' | sed 's|~/designs |~/designs ~/shop |' >>"$work/restore"
grep -q '~/designs ~/shop ' "$work/restore" || die "the restore of the guide has no place for another project"
echo 'set +e' >>"$work/restore"
block 'diff ~/access-now.txt' >>"$work/restore"
cat "$work/restore"
bash -eu "$work/restore" | tee "$work/changes" || true
back="$(sed -n 's/^< .*token \([0-9a-f]\{16\}\).*revoked.*/\1/p' "$work/changes")"
[ -n "$back" ] || die "the comparison does not show what was revoked"
if curl -s "$url" >/dev/null; then die "it answers before the accesses were looked at"; fi
"$HOME/.agentdesign/versions/0.0.2/agentdesign" access revoke "$back"
to=0.0.2
eval "$(block 'agentdesign update $to')"
[ "$(agentdesign --version)" = 0.0.2 ] || die "not 0.0.2 again"
all_is_well
[ "$(answers "$later" "$shop")" = 401 ] || die "what was revoked is back"

step "To 0.0.1 and back, the second time with no network"
agentdesign update 0.0.1
[ "$(agentdesign --version)" = 0.0.1 ] || die "not 0.0.1 again"
kill $mirror # What is on the disk needs none.
agentdesign update 0.0.2
[ "$(agentdesign --version)" = 0.0.2 ] || die "not 0.0.2 once more"
all_is_well

step "Uninstall: the designs and the accesses stay"
agentdesign uninstall
if curl -s "$url" >/dev/null; then die "it still answers"; fi
[ ! -L "$HOME/.local/bin/agentdesign" ] || die "the command is still there"
[ ! -e "$HOME/.agentdesign/versions" ] || die "the versions are still there"
[ -f "$HOME/designs/card.opendesign" ] && [ -f "$HOME/.agentdesign/data/access.sqlite" ] || die "the work is gone"

printf '\nAll passed.\n'
