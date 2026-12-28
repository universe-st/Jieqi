# shellcheck shell=bash
#
# Locates the Android release signing material.
#
# Signing material NEVER lives in this repository. By default the keystore and its credential file
# live in ~/.config/jieqi-signing/ (directory mode 700):
#
#   jieqi-release.keystore   private signing key (mode 600)
#   keystore.env             JIEQI_KEY_ALIAS / JIEQI_KEYSTORE_PASSWORD (mode 600)
#
# Environment variables override values from keystore.env:
#
#   JIEQI_KEYSTORE            path to the .keystore file
#   JIEQI_KEY_ALIAS           key alias (default: jieqi)
#   JIEQI_KEYSTORE_PASSWORD   store/key password
#   JIEQI_KEY_PASSWORD        key password (defaults to JIEQI_KEYSTORE_PASSWORD)
#   JIEQI_SIGNING_DIR         config directory (default: ~/.config/jieqi-signing)
#   JIEQI_SIGNING_ENV         credential file (default: $JIEQI_SIGNING_DIR/keystore.env)

jieqi_load_signing_env() {
  local caller_dir="${JIEQI_SIGNING_DIR-}"
  local caller_env="${JIEQI_SIGNING_ENV-}"
  local caller_keystore="${JIEQI_KEYSTORE-}"
  local caller_alias="${JIEQI_KEY_ALIAS-}"
  local caller_storepass="${JIEQI_KEYSTORE_PASSWORD-}"
  local caller_keypass="${JIEQI_KEY_PASSWORD-}"

  JIEQI_SIGNING_DIR="${caller_dir:-$HOME/.config/jieqi-signing}"
  JIEQI_SIGNING_ENV="${caller_env:-$JIEQI_SIGNING_DIR/keystore.env}"

  if [[ -f "$JIEQI_SIGNING_ENV" ]]; then
    local mode
    mode="$(stat -f '%Lp' "$JIEQI_SIGNING_ENV" 2>/dev/null || stat -c '%a' "$JIEQI_SIGNING_ENV" 2>/dev/null || true)"
    if [[ -n "$mode" && "$mode" != "600" && "$mode" != "400" ]]; then
      echo "warning: $JIEQI_SIGNING_ENV is mode $mode (expected 600); run: chmod 600 \"$JIEQI_SIGNING_ENV\"" >&2
    fi
    set -a
    # shellcheck disable=SC1090
    source "$JIEQI_SIGNING_ENV"
    set +a
  fi

  # Explicit environment variables win over the credential file.
  JIEQI_KEYSTORE="${caller_keystore:-${JIEQI_KEYSTORE:-$JIEQI_SIGNING_DIR/jieqi-release.keystore}}"
  JIEQI_KEY_ALIAS="${caller_alias:-${JIEQI_KEY_ALIAS:-jieqi}}"
  if [[ -n "$caller_storepass" ]]; then
    JIEQI_KEYSTORE_PASSWORD="$caller_storepass"
  fi
  if [[ -n "$caller_keypass" ]]; then
    JIEQI_KEY_PASSWORD="$caller_keypass"
  fi
  if [[ -z "${JIEQI_KEY_PASSWORD:-}" && -n "${JIEQI_KEYSTORE_PASSWORD:-}" ]]; then
    JIEQI_KEY_PASSWORD="$JIEQI_KEYSTORE_PASSWORD"
  fi

  export JIEQI_SIGNING_DIR JIEQI_SIGNING_ENV JIEQI_KEYSTORE JIEQI_KEY_ALIAS
  export JIEQI_KEYSTORE_PASSWORD="${JIEQI_KEYSTORE_PASSWORD:-}"
  export JIEQI_KEY_PASSWORD="${JIEQI_KEY_PASSWORD:-}"
}

jieqi_load_signing_env
