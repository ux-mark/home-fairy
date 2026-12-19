#!/bin/bash
# The one place that knows how to reach the Pi.
#
#   scripts/pi-ssh.sh target                    print user@address
#   scripts/pi-ssh.sh run -- <remote command>   run it on the Pi (stdin passes through)
#   scripts/pi-ssh.sh put <local> <remote>      copy a file to the Pi
#   scripts/pi-ssh.sh get <remote> <local>      copy a file from the Pi
#
# Remote paths are relative to the Pi user's home.
#
# Copies stream over a plain ssh command, never scp. The Pi's login shell
# prints a line ("Agent pid …") at the start of every session, and scp's
# protocol takes any such line for an error (release 7's snapshot). A copy
# lands under a temporary name and is moved into place only once its sha256
# matches the other end's.
#
# Two ways in:
#
# - A Release or a production session from Code Fairy. Docker Fairy's SSH host
#   (docker-fairy #420) puts a key made for that run in the environment, lasting
#   minutes. The key and its certificate are written to a private temporary
#   folder for this one call and removed when it ends; the connection is
#   read from the environment, never from a file in the repo:
#     FAIRY_SSH_TARGET       user@address
#     FAIRY_SSH_KEY          the private key, as text
#     FAIRY_SSH_CERT         its certificate, as text (optional)
#     FAIRY_SSH_KNOWN_HOSTS  the Pi's host-key line, checked strictly
#
# - The owner's Mac, with no FAIRY_SSH_KEY set: his own ssh setup (key or
#   password), to queen@192.168.10.201, exactly as deploy-to-pi.sh always did.
#   PI_HOST=user@address sends it to another Pi instead (bog-witch, say). A
#   Release ignores PI_HOST: its key names the one address it is for.
#
# Inside a Fairy environment there is no third way: without the run's key this
# stops and says so, rather than waiting on a password nobody can type.
set -euo pipefail

MAC_DEFAULT_TARGET="queen@192.168.10.201"
FAIRY_ENVIRONMENT_MARKER="${FAIRY_ENVIRONMENT_MARKER:-/workspace/.container-name}"

die() {
  echo "pi-ssh: $*" >&2
  exit 3
}

SSH_OPTS=(-o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=4)
WORK=""
cleanup() { if [ -n "$WORK" ]; then rm -rf "$WORK"; fi; }
trap cleanup EXIT

if [ -n "${FAIRY_SSH_KEY:-}" ]; then
  TARGET="${FAIRY_SSH_TARGET:-}"
  [ -n "$TARGET" ] || die "FAIRY_SSH_KEY is set but FAIRY_SSH_TARGET is not: no address to use it on."
  case "$TARGET" in *@*) ;; *) die "FAIRY_SSH_TARGET must be user@address, not '$TARGET'." ;; esac
  [ -n "${FAIRY_SSH_KNOWN_HOSTS:-}" ] \
    || die "FAIRY_SSH_KNOWN_HOSTS is not set, so the Pi's host key can't be checked. Nothing was sent."

  WORK="$(mktemp -d "${TMPDIR:-/tmp}/pi-ssh.XXXXXX")"
  chmod 700 "$WORK"
  ( umask 077
    printf '%s\n' "$FAIRY_SSH_KEY" > "$WORK/id"
    printf '%s\n' "$FAIRY_SSH_KNOWN_HOSTS" > "$WORK/known_hosts"
    if [ -n "${FAIRY_SSH_CERT:-}" ]; then printf '%s\n' "$FAIRY_SSH_CERT" > "$WORK/id-cert.pub"; fi )

  # -F none: nothing from an ssh config in the environment joins in.
  SSH_OPTS=(-F none "${SSH_OPTS[@]}"
    -i "$WORK/id" -o IdentitiesOnly=yes -o IdentityAgent=none
    -o UserKnownHostsFile="$WORK/known_hosts" -o GlobalKnownHostsFile=/dev/null
    -o StrictHostKeyChecking=yes -o BatchMode=yes -o PasswordAuthentication=no
    -o KbdInteractiveAuthentication=no)
  if [ -f "$WORK/id-cert.pub" ]; then SSH_OPTS+=(-o CertificateFile="$WORK/id-cert.pub"); fi
elif [ -e "$FAIRY_ENVIRONMENT_MARKER" ]; then
  die "no SSH key came with this run. The Pi is reached only with the short-lived key Docker Fairy makes for a Release or a production session: press Release, or open a production session from the conversation's menu. Nothing was sent to the Pi."
else
  # PI_HOST picks another Pi from the Mac, e.g. PI_HOST=bog-witch@home-fairy.local.
  TARGET="${PI_HOST:-${FAIRY_SSH_TARGET:-$MAC_DEFAULT_TARGET}}"
fi

# sha256 of a file, on whichever tool this machine has (shasum on macOS).
local_sha() {
  if command -v sha256sum > /dev/null 2>&1; then sha256sum -- "$1"; else shasum -a 256 -- "$1"; fi \
    | awk '{print $1}'
}
# The Pi user's login shell is fish, which reads a remote command its own way.
# So every remote step here is `bash -c '<script>' pi-ssh <paths>`: fish and
# bash read that alike as long as the script holds no quote or backslash and
# the paths are plain characters. Both are checked before anything is sent.
plain_path() {
  [[ "$1" =~ ^[A-Za-z0-9._/+-]+$ ]] \
    || die "the path '$1' has characters this helper won't send to the Pi."
}
on_pi() {
  local script="$1"
  shift
  case "$script" in *"'"* | *\\*) die "internal: a remote script holds a quote or a backslash." ;; esac
  for p in "$@"; do plain_path "$p"; done
  ssh "${SSH_OPTS[@]}" "$TARGET" "bash -c '$script' pi-ssh $*"
}
# sha256 of a file on the Pi. The login shell may print first; only a hash
# line counts.
remote_sha() {
  on_pi 'sha256sum -- "$1"' "$1" < /dev/null 2> /dev/null \
    | grep -Eo '^[0-9a-f]{64}' | tail -n 1 || true
}

cmd="${1:-}"
[ $# -gt 0 ] && shift
case "$cmd" in
  target)
    echo "$TARGET"
    ;;
  run)
    [ "${1:-}" = "--" ] && shift
    [ $# -gt 0 ] || die "run needs a remote command."
    status=0
    ssh "${SSH_OPTS[@]}" "$TARGET" "$@" || status=$?
    exit "$status"
    ;;
  put)
    [ $# -eq 2 ] || die "put needs <local> <remote>."
    [ -f "$1" ] || die "put: no file $1 here."
    plain_path "$2"
    remote_part="$2.part.$$"
    # The login shell's chatter goes to our stdout, which nobody reads here.
    on_pi 'cat > "$1"' "$remote_part" < "$1" > /dev/null \
      || die "put: couldn't write $remote_part on the Pi."
    want="$(local_sha "$1")"
    got="$(remote_sha "$remote_part")"
    if [ -z "$want" ] || [ "$want" != "$got" ]; then
      on_pi 'rm -f -- "$1"' "$remote_part" < /dev/null > /dev/null || true
      die "put: the copy on the Pi doesn't match $1 (sha256 ${want:-none} here, ${got:-none} there). $2 is unchanged."
    fi
    on_pi 'mv -f -- "$1" "$2"' "$remote_part" "$2" < /dev/null > /dev/null \
      || die "put: couldn't move $remote_part into place as $2."
    ;;
  get)
    [ $# -eq 2 ] || die "get needs <remote> <local>."
    plain_path "$1"
    marker="PI-SSH-BEGIN-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
    raw="$(mktemp "$2.raw.XXXXXX")"
    body="$(mktemp "$2.part.XXXXXX")"
    trap 'rm -f "$raw" "$body"; cleanup' EXIT
    # Whatever the login shell prints comes before the marker; the file
    # follows it, byte for byte.
    on_pi 'test -f "$1" || { echo no such file >&2; exit 4; }; echo; echo "$2"; exec cat -- "$1"' "$1" "$marker" \
      < /dev/null > "$raw" || die "get: couldn't read $1 on the Pi."
    at="$(grep -abo -m1 -- "$marker" "$raw" | head -n 1 | cut -d: -f1 || true)"
    [ -n "$at" ] || die "get: the Pi's answer for $1 had no start marker. Nothing was kept."
    tail -c "+$((at + ${#marker} + 2))" "$raw" > "$body"
    want="$(remote_sha "$1")"
    got="$(local_sha "$body")"
    if [ -z "$want" ] || [ "$want" != "$got" ]; then
      die "get: the copy of $1 doesn't match the Pi's (sha256 ${want:-none} there, ${got:-none} here). Nothing was kept."
    fi
    mv -f "$body" "$2"
    ;;
  *)
    die "usage: pi-ssh.sh target | run -- <command> | put <local> <remote> | get <remote> <local>"
    ;;
esac
