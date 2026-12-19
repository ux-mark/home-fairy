#!/bin/bash
# The one place that knows how to reach the Pi.
#
#   scripts/pi-ssh.sh target                    print user@address
#   scripts/pi-ssh.sh run -- <remote command>   run it on the Pi (stdin passes through)
#   scripts/pi-ssh.sh put <local> <remote>      copy a file to the Pi (scp -O)
#   scripts/pi-ssh.sh get <remote> <local>      copy a file from the Pi (scp -O)
#
# Remote paths are relative to the Pi user's home.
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
    status=0
    scp -O -q "${SSH_OPTS[@]}" "$1" "$TARGET:$2" || status=$?
    exit "$status"
    ;;
  get)
    [ $# -eq 2 ] || die "get needs <remote> <local>."
    status=0
    scp -O -q "${SSH_OPTS[@]}" "$TARGET:$1" "$2" || status=$?
    exit "$status"
    ;;
  *)
    die "usage: pi-ssh.sh target | run -- <command> | put <local> <remote> | get <remote> <local>"
    ;;
esac
