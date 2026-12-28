#!/usr/bin/env bash
#
# Creates the Android release keystore used by build-android-release.sh.
#
# The keystore and its password are NEVER stored in this repository. By default they live in
# ~/.config/jieqi-signing/ (directory mode 700):
#
#   jieqi-release.keystore   private key (mode 600)
#   keystore.env             credentials (mode 600)
#
# If no password is configured on first run, a 256-bit random password is generated and written to
# keystore.env. Existing credentials can be supplied through the environment (JIEQI_KEYSTORE,
# JIEQI_KEY_ALIAS, JIEQI_KEYSTORE_PASSWORD, JIEQI_SIGNING_DIR, JIEQI_SIGNING_ENV).
#
# Usage:  scripts/gen-keystore.sh [output.keystore]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./signing-env.sh
source "$SCRIPT_DIR/signing-env.sh"

if [[ $# -ge 1 && -n "${1:-}" ]]; then
  export JIEQI_KEYSTORE="$1"
  JIEQI_KEY_ALIAS="${JIEQI_KEY_ALIAS:-jieqi}"
fi

KEYSTORE="$JIEQI_KEYSTORE"
ALIAS="$JIEQI_KEY_ALIAS"
STOREPASS="${JIEQI_KEYSTORE_PASSWORD:-}"
KEYPASS="${JIEQI_KEY_PASSWORD:-$STOREPASS}"
VALIDITY="${JIEQI_KEY_VALIDITY:-10000}"

# Never allow signing material inside the checkout, even if someone passes a path explicitly.
case "$KEYSTORE" in
  "$ROOT"|"$ROOT"/*)
    echo "error: refusing to use a keystore inside the repository: $KEYSTORE" >&2
    echo "       keep it outside the checkout (default: ~/.config/jieqi-signing/jieqi-release.keystore)." >&2
    exit 1
    ;;
esac
if [[ "$KEYSTORE" != /* ]]; then
  case "$PWD/$KEYSTORE" in
    "$ROOT"|"$ROOT"/*)
      echo "error: refusing to use a keystore inside the repository: $PWD/$KEYSTORE" >&2
      exit 1
      ;;
  esac
fi

# keytool ships with the JDK; find one the same way the release script does.
# shellcheck source=./java-home.sh
source "$SCRIPT_DIR/java-home.sh"
resolve_java_home

if [[ -f "$KEYSTORE" ]]; then
  if [[ -z "$STOREPASS" ]]; then
    echo "error: keystore exists but no password is configured: $KEYSTORE" >&2
    echo "       set JIEQI_KEYSTORE_PASSWORD or put it in $JIEQI_SIGNING_ENV (mode 600)." >&2
    exit 1
  fi
  if ! "$JAVA_HOME/bin/keytool" -list -keystore "$KEYSTORE" -alias "$ALIAS" -storepass "$STOREPASS" >/dev/null 2>&1; then
    echo "error: cannot open $KEYSTORE (alias '$ALIAS') with the configured password." >&2
    echo "       check JIEQI_KEYSTORE_PASSWORD / $JIEQI_SIGNING_ENV." >&2
    exit 1
  fi
  echo "keystore already exists: $KEYSTORE"
  exit 0
fi

umask 077

if [[ -z "$STOREPASS" ]]; then
  if [[ -e "$JIEQI_SIGNING_ENV" ]]; then
    echo "error: $JIEQI_SIGNING_ENV exists but does not define JIEQI_KEYSTORE_PASSWORD." >&2
    exit 1
  fi
  STOREPASS="$(openssl rand -hex 32)"
  KEYPASS="$STOREPASS"
  mkdir -p "$(dirname "$JIEQI_SIGNING_ENV")"
  chmod 700 "$(dirname "$JIEQI_SIGNING_ENV")" 2>/dev/null || true
  cat > "$JIEQI_SIGNING_ENV" <<EOF
# JieQi Android release signing credentials — keep private, never commit.
JIEQI_KEY_ALIAS=$ALIAS
JIEQI_KEYSTORE_PASSWORD=$STOREPASS
EOF
  chmod 600 "$JIEQI_SIGNING_ENV"
fi

KEYSTORE_DIR="$(dirname "$KEYSTORE")"
mkdir -p "$KEYSTORE_DIR"
chmod 700 "$KEYSTORE_DIR" 2>/dev/null || true

"$JAVA_HOME/bin/keytool" -genkeypair \
  -keystore "$KEYSTORE" \
  -alias "$ALIAS" \
  -keyalg RSA -keysize 4096 -validity "$VALIDITY" \
  -storetype PKCS12 \
  -storepass "$STOREPASS" -keypass "$KEYPASS" \
  -dname "CN=JieQi, OU=Games, O=JieQi, L=Guangzhou, ST=Guangdong, C=CN"
chmod 600 "$KEYSTORE"

echo "created $KEYSTORE"
echo "  alias:       $ALIAS"
echo "  credentials: $JIEQI_SIGNING_ENV (mode 600, outside the repository)"
"$JAVA_HOME/bin/keytool" -list -v -keystore "$KEYSTORE" -storepass "$STOREPASS" | grep -E "Alias name|Valid|SHA256:" | head -6
