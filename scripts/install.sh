#!/bin/sh
# Installs the agentdesign server and its `agentdesign` command, for the user who runs it. Linux with
# glibc, x64 or arm64; needs only sh, tar, sha256sum, and curl or wget.
#
#   curl -fsSL -o install-agentdesign.sh https://github.com/buildermaxi/agentdesign/releases/latest/download/install.sh &&
#     sh install-agentdesign.sh
#
# In two steps: into a pipe, a download that fails leaves `sh` with nothing to do, which passes for a success.
#
# Environment:
#   AGENTDESIGN_VERSION       the version to install (default: the latest)
#   AGENTDESIGN_HOME          where all of it goes (default: ~/.agentdesign)
#   AGENTDESIGN_BIN_DIR       where the command goes (default: where it is, or ~/.local/bin)
#   AGENTDESIGN_RELEASES_URL  a mirror of the releases (default: GitHub's)
#
# It starts nothing and asks for no password: `agentdesign up` is next.
set -eu

fail() {
  printf '\nagentdesign install: %s\n' "$1" >&2
  exit 1
}

fetch() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then
    wget -q "$1" -O "$2"
  else
    fail "curl or wget is required."
  fi
}

# All in a function, called on the last line: a script cut short by the network runs nothing.
main() {
  releases="${AGENTDESIGN_RELEASES_URL:-https://github.com/buildermaxi/agentdesign/releases}"
  home="${AGENTDESIGN_HOME:-$HOME/.agentdesign}"
  version="${AGENTDESIGN_VERSION:-}"
  # Written there by the last install: an update puts the command where it was asked for.
  bin="${AGENTDESIGN_BIN_DIR:-}"
  if [ -z "$bin" ] && [ -f "$home/command" ]; then bin="$(dirname "$(cat "$home/command")")"; fi
  bin="${bin:-$HOME/.local/bin}"
  for folder in "$home" "$bin"; do
    case "$folder" in
      *[[:space:]\"\'\`\\\$%*?{}\#,\;\&\|\<\>\(\)!~^=:]* | *\[* | *\]*)
        fail "$folder has a character systemd or a shell would read as something else." ;;
      /*) ;;
      *) fail "AGENTDESIGN_HOME and AGENTDESIGN_BIN_DIR are absolute paths; got $folder." ;;
    esac
  done

  if [ "$(id -u)" -eq 0 ]; then
    fail "not as root: the browser of the screenshots refuses it, and the server needs no such right.
Make a user for it, then run this again as that user:

  adduser design && usermod -aG sudo design && loginctl enable-linger design && su - design"
  fi
  [ "$(uname -s)" = Linux ] || fail "the server runs on Linux. On $(uname -s), use the app."
  case "$(uname -m)" in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) fail "there is no build for $(uname -m)." ;;
  esac
  for needed in tar sha256sum; do
    command -v "$needed" >/dev/null 2>&1 || fail "$needed is required."
  done

  mkdir -p "$home/versions" "$bin"
  chmod 700 "$home"
  # Links resolved, as the command itself sees it.
  home="$(cd "$home" && pwd -P)"
  command_path="$bin/agentdesign"
  if [ -e "$command_path" ] || [ -L "$command_path" ]; then
    [ "$(readlink "$command_path" 2>/dev/null || true)" = "$home/current/agentdesign" ] ||
      fail "another program is at $command_path: remove it, or set AGENTDESIGN_BIN_DIR."
  fi

  if [ -n "$version" ]; then from="$releases/download/v$version"; else from="$releases/latest/download"; fi
  archive="agentdesign-linux-$arch.tar.gz"
  staging="$(mktemp -d "$home/versions/.staging-XXXXXX")"
  trap 'rm -rf "$staging"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  printf 'Downloading agentdesign %s\n' "${version:-(latest)}"
  fetch "$from/SHA256SUMS" "$staging/SHA256SUMS" ||
    fail "nothing to install at $from: that version may not be published (see $releases).
From source meanwhile: https://github.com/buildermaxi/agentdesign/blob/main/docs/self-hosting.md"
  fetch "$from/$archive" "$staging/$archive" || fail "could not download $from/$archive."
  expected="$(sed -n "s/^\([0-9a-f]\{64\}\) [ *]$archive\$/\1/p" "$staging/SHA256SUMS")"
  [ -n "$expected" ] || fail "the release says no checksum for $archive."
  [ "$(sha256sum <"$staging/$archive" | cut -d' ' -f1)" = "$expected" ] ||
    fail "$archive is not what the release says it is: nothing was installed. Try again."

  mkdir "$staging/release"
  tar -xzf "$staging/$archive" -C "$staging/release" --strip-components=1
  "$staging/release/node" --version >/dev/null 2>&1 ||
    fail "its Node does not run here: it needs glibc 2.28 or later (not Alpine's musl)."
  installed="$(cat "$staging/release/VERSION")"

  # Over one that is there, which may be damaged. A server that runs from it goes on: it is the same.
  if [ -e "$home/versions/$installed" ]; then mv "$home/versions/$installed" "$staging/former"; fi
  mv "$staging/release" "$home/versions/$installed"
  # A link renamed over the former: there is always one.
  ln -s "versions/$installed" "$staging/current"
  mv -fT "$staging/current" "$home/current"
  ln -sfn "$home/current/agentdesign" "$command_path"
  printf '%s\n' "$command_path" >"$home/command"
  printf 'Installed agentdesign %s\n' "$installed"

  case ":$PATH:" in
    *":$bin:"*) shown=agentdesign ;;
    *)
      shown="$command_path"
      printf '\n%s is not on your PATH: open a new terminal, or add it with\n\n  export PATH="%s:$PATH"\n' "$bin" "$bin"
      ;;
  esac
  [ -f "$home/setup.json" ] || printf '\nNext, to reach it from your devices:\n\n  %s up\n\n' "$shown"
}

main
