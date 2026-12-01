#!/bin/sh
# CCode-Kit installer for macOS and Linux:
#   curl -fsSL https://raw.githubusercontent.com/ZepiGit/CCode-Kit/main/install.sh | sh
#
# Environment:
#   CCKIT_REF=<branch, tag or commit>  Install that ref instead of "main".
#   CCKIT_NO_SETUP=1                   Install only; do not start "cckit setup".
#
# Everything runs inside main(), which is called on the last line. A download that
# stops early therefore defines functions and runs nothing.

set -eu

REPO_URL=https://github.com/ZepiGit/CCode-Kit
NODE_MIN=24

use_colour() {
  bold='' red='' yellow='' reset=''
  if [ -t 1 ] && [ -t 2 ] && [ -z "${NO_COLOR:-}" ]; then
    esc=$(printf '\033')
    bold="${esc}[1m"
    red="${esc}[31m"
    yellow="${esc}[33m"
    reset="${esc}[0m"
  fi
}

say() {
  printf '%sccode-kit:%s %s\n' "$bold" "$reset" "$*"
}

warn() {
  printf '%sccode-kit: warning:%s %s\n' "$yellow" "$reset" "$*" >&2
}

fail() {
  printf '%sccode-kit: error:%s %s\n' "$red" "$reset" "$*" >&2
}

die() {
  fail "$*"
  exit 1
}

# Succeeds when $1 exists and is writable, or does not exist yet and could be
# created because its nearest existing parent is a writable directory.
can_write() {
  wdir=$1
  case $wdir in
    /*) ;;
    *) return 1 ;;
  esac
  while [ ! -e "$wdir" ]; do
    wdir=${wdir%/*}
    [ -n "$wdir" ] || wdir=/
  done
  [ -d "$wdir" ] && [ -w "$wdir" ] && [ -x "$wdir" ]
}

check_node() {
  problems=0
  if command -v node >/dev/null 2>&1; then
    node_major=$(node -p "process.versions.node.split('.')[0]" 2>/dev/null) || node_major=''
    node_version=$(node --version 2>/dev/null) || node_version=''
    case $node_major in
      '' | *[!0-9]*)
        fail 'Could not read the Node.js version from "node".'
        problems=1
        ;;
      *)
        if [ "$node_major" -lt "$NODE_MIN" ]; then
          fail "Node.js ${node_version:-$node_major} was found, but CCode-Kit needs Node.js $NODE_MIN or newer."
          problems=1
        fi
        ;;
    esac
  else
    fail '"node" was not found on your PATH.'
    problems=1
  fi
  if ! command -v npm >/dev/null 2>&1; then
    fail '"npm" was not found on your PATH.'
    problems=1
  fi
  if [ "$problems" -ne 0 ]; then
    die "Install Node.js $NODE_MIN or newer (npm comes with it) from https://nodejs.org/ and run this installer again."
  fi
}

check_ref() {
  case $1 in
    *[!A-Za-z0-9._/-]* | *..* | *//* | /* | */ | -* | .*)
      die "CCKIT_REF \"$1\" is not a branch, tag or commit name. Use letters, digits, \".\", \"_\", \"/\" and \"-\" only."
      ;;
  esac
}

# Prints $1 in single quotes, so that a shell reads back exactly the same text.
sh_quote() {
  sq_rest=$1
  sq_out=
  sq_mark="'"
  while :; do
    case $sq_rest in
      *"$sq_mark"*)
        sq_head=${sq_rest%%"$sq_mark"*}
        sq_rest=${sq_rest#*"$sq_mark"}
        sq_out=$sq_out$sq_head"'\\''"
        ;;
      *) break ;;
    esac
  done
  printf "'%s'" "$sq_out$sq_rest"
}

path_hint() {
  case ":${PATH:-}:" in
    *":$1:"* | *":$1/:"*) return 0 ;;
  esac
  warn "$1 is not on your PATH, so your shell cannot find \"cckit\" yet."
  say 'Add this line to your shell profile (for example ~/.zshrc or ~/.bashrc), then open a new terminal:'
  # The user pastes this line into a profile: the folder is quoted so that its name is taken
  # literally, and $PATH stays unexpanded so that the profile adds the live value.
  # shellcheck disable=SC2016
  printf '  export PATH=%s:"$PATH"\n' "$(sh_quote "$1")"
}

main() {
  use_colour
  check_node

  ref=${CCKIT_REF:-main}
  check_ref "$ref"
  url="$REPO_URL/archive/$ref.tar.gz"

  prefix=$(npm prefix -g) || die 'npm could not report its global folder ("npm prefix -g" failed).'
  retry_hint="Check your network connection and, if you set CCKIT_REF, that the branch, tag or commit exists."

  if can_write "$prefix/lib/node_modules" && can_write "$prefix/bin"; then
    bindir=$prefix/bin
    say "Installing CCode-Kit ($ref) with npm..."
    npm install -g "$url" </dev/null || die "npm could not install CCode-Kit. $retry_hint"
  else
    [ -n "${HOME:-}" ] || die "npm's global folder $prefix is not writable and HOME is not set, so there is nowhere to install."
    prefix=$HOME/.local
    bindir=$prefix/bin
    say "npm's global folder is not writable for you. Installing CCode-Kit ($ref) into $prefix instead of using sudo..."
    npm install -g --prefix "$prefix" "$url" </dev/null || die "npm could not install CCode-Kit. $retry_hint"
  fi

  [ -x "$bindir/cckit" ] ||
    die "npm finished, but $bindir/cckit does not exist. Please report this at $REPO_URL/issues."
  say "Installed $bindir/cckit"

  status=0
  if [ "${CCKIT_NO_SETUP:-}" = 1 ]; then
    say 'Skipping setup because CCKIT_NO_SETUP=1. Run "cckit setup" when you are ready.'
  elif [ -t 1 ] && (exec </dev/tty) 2>/dev/null; then
    say 'Starting setup...'
    trap : INT
    "$bindir/cckit" setup </dev/tty || status=$?
    trap - INT
  else
    say 'Run "cckit setup" in a terminal to finish.'
  fi

  case $status in
    0) ;;
    130)
      printf '\n'
      say 'Setup did not finish; run "cckit setup" again.'
      ;;
    *)
      fail 'Setup did not finish; run "cckit setup" again.'
      ;;
  esac

  path_hint "$bindir"
  exit "$status"
}

main "$@"
