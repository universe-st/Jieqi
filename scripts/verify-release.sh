#!/usr/bin/env bash
#
# verify-release.sh — read-only release gate for a signed 揭棋 Android APK.
#
#   ./scripts/verify-release.sh                                  # newest release/jieqi-*-release.apk
#   ./scripts/verify-release.sh release/jieqi-1.7.1-release.apk
#   EXPECT_VERSION=1.8.0 EXPECT_CODE=28 ./scripts/verify-release.sh release/jieqi-1.8.0-release.apk
#   ./scripts/verify-release.sh path/to/app.apk --expect-version 1.8.0 --expect-code 28
#
# What it checks:
#   1. artifact exists, size, SHA-256;
#   2. aapt2/aapt badging: package, versionName, versionCode, minSdk, targetSdk, application-label;
#   3. apksigner verify --print-certs: the APK signature actually verifies;
#   4. APK contents: assets/www is present, lists index.html / JS bundles, and checks that the
#      expected version string and core player-facing copy are inside the shipped web bundle.
#
# Environment overrides:
#   EXPECT_VERSION   expected versionName (default: parsed from jieqi-<version>-release.apk, else package.json)
#   EXPECT_CODE      expected versionCode (default: unset -> reported, not asserted)
#   EXPECT_PACKAGE   expected application id (default: com.jieqi.game)
#   EXPECT_LABEL     expected application label (default: 揭棋)
#   EXPECT_MIN_SDK   expected minSdk (optional)
#   EXPECT_TARGET_SDK expected targetSdk (optional)
#   EXPECT_CERT_SHA256 expected signer certificate SHA-256, lowercase hex (optional)
#   EXPECT_STRINGS   comma-separated copy that must appear in the web bundle (default: 揭棋,标准,混斗,迷雾,联机对战,局域网对战,蓝牙对战)
#   EXPECT_SHA256    expected APK SHA-256 (optional)
#   ANDROID_HOME / ANDROID_SDK_ROOT   Android SDK location
#
# Missing tools (SDK, aapt/aapt2, apksigner, unzip, sha256) are hard errors: this script never fakes a pass.
# It does not modify the APK, the keystore or the release build pipeline.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

usage() { sed -n '2,30p' "$0" | sed -E 's/^# ?//'; }

if [[ -t 1 ]]; then
  C_OK=$'\033[1;32m'; C_BAD=$'\033[1;31m'; C_STEP=$'\033[1;33m'; C_OFF=$'\033[0m'
else
  C_OK=''; C_BAD=''; C_STEP=''; C_OFF=''
fi

step() { printf '\n%s==> %s%s\n' "$C_STEP" "$1" "$C_OFF"; }
ok()   { printf '  %s✓%s %s\n' "$C_OK" "$C_OFF" "$*"; }
bad()  { printf '  %s✗ FAIL%s %s\n' "$C_BAD" "$C_OFF" "$*" >&2; FAILED=$((FAILED + 1)); }
die()  { printf '\n%serror: %s%s\n' "$C_BAD" "$*" "$C_OFF" >&2; exit 1; }

FAILED=0

APK_ARG=""
EXPECT_VERSION_ARG=""
EXPECT_CODE_ARG=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --expect-version)
      [[ $# -ge 2 ]] || { echo "error: --expect-version needs a value" >&2; exit 2; }
      EXPECT_VERSION_ARG="$2"; shift 2 ;;
    --expect-version=*) EXPECT_VERSION_ARG="${1#*=}"; shift ;;
    --expect-code)
      [[ $# -ge 2 ]] || { echo "error: --expect-code needs a value" >&2; exit 2; }
      EXPECT_CODE_ARG="$2"; shift 2 ;;
    --expect-code=*) EXPECT_CODE_ARG="${1#*=}"; shift ;;
    --) shift; break ;;
    -*) echo "error: unknown option: $1" >&2; usage >&2; exit 2 ;;
    *)
      if [[ -z "$APK_ARG" ]]; then APK_ARG="$1"; shift
      else echo "error: unexpected argument: $1" >&2; exit 2; fi ;;
  esac
done

# ---------------------------------------------------------------------------------------------
# Resolve the APK
# ---------------------------------------------------------------------------------------------
if [[ -z "$APK_ARG" ]]; then
  shopt -s nullglob
  candidates=( release/jieqi-*-release.apk )
  shopt -u nullglob
  filtered=()
  for f in "${candidates[@]}"; do
    case "$(printf '%s' "$f" | tr '[:upper:]' '[:lower:]')" in
      *debug*) continue ;;
    esac
    filtered+=("$f")
  done
  [[ ${#filtered[@]} -gt 0 ]] || die "no release APK found under release/ (looked for release/jieqi-*-release.apk, excluding debug). Pass an APK path explicitly."
  APK="$(ls -1t "${filtered[@]}" | head -n 1)"
else
  APK="$APK_ARG"
fi
[[ -f "$APK" ]] || die "APK not found: $APK"
APK_ABS="$(cd "$(dirname "$APK")" && pwd)/$(basename "$APK")"
APK_BASE="$(basename "$APK")"

# Expected version: explicit flag / env > filename jieqi-<version>-release.apk > package.json.
EXPECT_VERSION="${EXPECT_VERSION_ARG:-${EXPECT_VERSION:-}}"
VERSION_SOURCE="explicit"
if [[ -z "$EXPECT_VERSION" ]]; then
  if [[ "$APK_BASE" =~ ^jieqi-(.+)-release\.apk$ ]]; then
    EXPECT_VERSION="${BASH_REMATCH[1]}"
    VERSION_SOURCE="filename"
  else
    EXPECT_VERSION="$(node -p "require('./package.json').version" 2>/dev/null || true)"
    VERSION_SOURCE="package.json"
  fi
fi
EXPECT_CODE="${EXPECT_CODE_ARG:-${EXPECT_CODE:-}}"
EXPECT_PACKAGE="${EXPECT_PACKAGE:-com.jieqi.game}"
EXPECT_LABEL="${EXPECT_LABEL:-揭棋}"
EXPECT_MIN_SDK="${EXPECT_MIN_SDK:-}"
EXPECT_TARGET_SDK="${EXPECT_TARGET_SDK:-}"
EXPECT_CERT_SHA256="${EXPECT_CERT_SHA256:-}"
EXPECT_SHA256="${EXPECT_SHA256:-}"
EXPECT_STRINGS="${EXPECT_STRINGS:-揭棋,标准,混斗,迷雾,联机对战,局域网对战,蓝牙对战}"

# ---------------------------------------------------------------------------------------------
# 1. Artifact
# ---------------------------------------------------------------------------------------------
step "Artifact"
FILE_BYTES="$(wc -c < "$APK" | tr -d ' ')"
SIZE_MB="$(awk -v b="$FILE_BYTES" 'BEGIN { printf "%.2f", b / 1048576 }')"
echo "  path:   $APK_ABS"
echo "  size:   ${SIZE_MB} MB (${FILE_BYTES} bytes)"
if [[ "$FILE_BYTES" -gt 0 ]]; then
  ok "APK exists and is non-empty (${SIZE_MB} MB)"
else
  bad "APK is empty: $APK_ABS"
fi

if command -v sha256sum >/dev/null 2>&1; then
  SHA256="$(sha256sum "$APK" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  SHA256="$(shasum -a 256 "$APK" | awk '{print $1}')"
else
  die "neither sha256sum nor shasum is available — cannot compute SHA-256."
fi
echo "  sha256: $SHA256"
if [[ -n "$EXPECT_SHA256" ]]; then
  if [[ "${SHA256,,}" == "${EXPECT_SHA256,,}" ]]; then ok "SHA-256 matches EXPECT_SHA256"; else bad "SHA-256 mismatch: expected $EXPECT_SHA256"; fi
else
  ok "SHA-256 computed"
fi
if [[ "$APK_BASE" == *debug* || "$APK_BASE" == *DEBUG* ]]; then
  echo "  note:   $APK_BASE looks like a debug build; release checks still run because it was passed explicitly."
fi

# ---------------------------------------------------------------------------------------------
# 2. Android SDK tools
# ---------------------------------------------------------------------------------------------
step "Locating Android SDK tools"
if [[ -z "${ANDROID_HOME:-}" && -z "${ANDROID_SDK_ROOT:-}" ]]; then
  for candidate in "$HOME/Library/Android/sdk" "$HOME/Android/Sdk" "/usr/local/lib/android/sdk" "/opt/android-sdk" "/opt/android"; do
    if [[ -d "$candidate" ]]; then export ANDROID_HOME="$candidate"; break; fi
  done
fi
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
[[ -n "$SDK" && -d "$SDK" ]] || die "Android SDK not found. Set ANDROID_HOME (or ANDROID_SDK_ROOT). Looked at: \$ANDROID_HOME, \$ANDROID_SDK_ROOT, ~/Library/Android/sdk, ~/Android/Sdk, /usr/local/lib/android/sdk."
echo "  ANDROID_HOME = $SDK"

find_sdk_tool() {
  local name="$1" found=""
  if [[ -d "$SDK/build-tools" ]]; then
    found="$(find "$SDK/build-tools" -maxdepth 2 -type f -name "$name" 2>/dev/null | (sort -V 2>/dev/null || sort) | tail -n 1 || true)"
  fi
  if [[ -z "$found" ]]; then found="$(command -v "$name" 2>/dev/null || true)"; fi
  printf '%s' "$found"
}

AAPT2="$(find_sdk_tool aapt2)"
AAPT="$(find_sdk_tool aapt)"
APKSIGNER="$(find_sdk_tool apksigner)"
[[ -n "$AAPT" || -n "$AAPT2" ]] || die "aapt/aapt2 not found in \$ANDROID_HOME/build-tools or PATH. Install Android SDK build-tools (or set ANDROID_HOME)."
[[ -n "$APKSIGNER" ]] || die "apksigner not found in \$ANDROID_HOME/build-tools or PATH. Install Android SDK build-tools (or set ANDROID_HOME)."

# ---------------------------------------------------------------------------------------------
# 3. Badging
# ---------------------------------------------------------------------------------------------
step "APK badging"
BADGING=""
BADGING_TOOL=""
BADGING_ERR=""
if [[ -n "$AAPT" ]]; then
  if BADGING="$("$AAPT" dump badging "$APK" 2>&1)"; then BADGING_TOOL="$AAPT"; fi
fi
if [[ -z "$BADGING_TOOL" && -n "$AAPT2" ]]; then
  BADGING_ERR="$BADGING"
  if BADGING="$("$AAPT2" dump badging "$APK" 2>&1)"; then BADGING_TOOL="$AAPT2"; fi
fi
if [[ -z "$BADGING_TOOL" ]]; then
  echo "$BADGING_ERR" >&2
  echo "$BADGING" >&2
  die "aapt/aapt2 could not read badging from $APK_ABS — is it a valid APK?"
fi
echo "  tool:    $BADGING_TOOL"

PKG_LINE="$(printf '%s\n' "$BADGING" | grep -m 1 '^package: ' || true)"
PKG_NAME="$(printf '%s\n' "$PKG_LINE" | sed -n "s/^package: name='\([^']*\)'.*/\1/p")"
# Anchor on the leading space so `platformBuildVersionName='…'` (capital V) can never be mistaken for these.
VER_NAME="$(printf '%s\n' "$PKG_LINE" | sed -n "s/.* versionName='\([^']*\)'.*/\1/p")"
VER_CODE="$(printf '%s\n' "$PKG_LINE" | sed -n "s/.* versionCode='\([^']*\)'.*/\1/p")"
MIN_SDK="$(printf '%s\n' "$BADGING" | sed -n "s/^minSdkVersion:'\([^']*\)'.*/\1/p" | head -n 1)"
if [[ -z "$MIN_SDK" ]]; then
  # `aapt dump badging` spells it sdkVersion; `aapt2 dump badging` spells it minSdkVersion.
  MIN_SDK="$(printf '%s\n' "$BADGING" | sed -n "s/^sdkVersion:'\([^']*\)'.*/\1/p" | head -n 1)"
fi
TARGET_SDK="$(printf '%s\n' "$BADGING" | sed -n "s/^targetSdkVersion:'\([^']*\)'.*/\1/p" | head -n 1)"
APP_LABEL="$(printf '%s\n' "$BADGING" | sed -n "s/^application-label:'\([^']*\)'.*/\1/p" | head -n 1)"

echo "  package:          ${PKG_NAME:-<missing>}"
echo "  versionName/code: ${VER_NAME:-<missing>}/${VER_CODE:-<missing>}"
echo "  minSdk:           ${MIN_SDK:-<missing>}"
echo "  targetSdk:        ${TARGET_SDK:-<missing>}"
echo "  application-label:${APP_LABEL:-<missing>}"

if [[ -n "$PKG_NAME" && ( -z "$EXPECT_PACKAGE" || "$PKG_NAME" == "$EXPECT_PACKAGE" ) ]]; then
  ok "package: $PKG_NAME"
else
  bad "package mismatch: got '${PKG_NAME:-<missing>}', expected '$EXPECT_PACKAGE'"
fi
if [[ -z "$EXPECT_VERSION" ]]; then
  echo "  note: no expected version could be inferred; versionName assertion skipped."
elif [[ "$VER_NAME" == "$EXPECT_VERSION" ]]; then
  ok "versionName $VER_NAME matches expected $EXPECT_VERSION (from $VERSION_SOURCE)"
else
  bad "versionName mismatch: APK reports '$VER_NAME', expected '$EXPECT_VERSION' (from $VERSION_SOURCE); override with EXPECT_VERSION or --expect-version"
fi
if [[ -n "$EXPECT_CODE" ]]; then
  if [[ "$VER_CODE" == "$EXPECT_CODE" ]]; then ok "versionCode $VER_CODE matches expected $EXPECT_CODE"; else bad "versionCode mismatch: APK reports '$VER_CODE', expected '$EXPECT_CODE' (override with EXPECT_CODE or --expect-code)"; fi
else
  echo "  note: EXPECT_CODE not set — versionCode $VER_CODE reported but not asserted (set EXPECT_CODE or --expect-code to gate it)."
fi
if [[ -n "$APP_LABEL" && ( -z "$EXPECT_LABEL" || "$APP_LABEL" == "$EXPECT_LABEL" ) ]]; then
  ok "application-label: $APP_LABEL"
else
  bad "application-label mismatch: got '${APP_LABEL:-<missing>}', expected '$EXPECT_LABEL'"
fi
if [[ -n "$MIN_SDK" ]]; then ok "minSdk $MIN_SDK"; else bad "minSdk missing from badging"; fi
if [[ -n "$TARGET_SDK" ]]; then ok "targetSdk $TARGET_SDK"; else bad "targetSdk missing from badging"; fi
if [[ -n "$EXPECT_MIN_SDK" ]]; then
  if [[ "$MIN_SDK" == "$EXPECT_MIN_SDK" ]]; then ok "minSdk matches EXPECT_MIN_SDK ($EXPECT_MIN_SDK)"; else bad "minSdk mismatch: got '$MIN_SDK', expected '$EXPECT_MIN_SDK'"; fi
fi
if [[ -n "$EXPECT_TARGET_SDK" ]]; then
  if [[ "$TARGET_SDK" == "$EXPECT_TARGET_SDK" ]]; then ok "targetSdk matches EXPECT_TARGET_SDK ($EXPECT_TARGET_SDK)"; else bad "targetSdk mismatch: got '$TARGET_SDK', expected '$EXPECT_TARGET_SDK'"; fi
fi
# ---------------------------------------------------------------------------------------------
# 3b. Native link plugin — manifest permissions (1.10: LAN + Bluetooth Classic)
# ---------------------------------------------------------------------------------------------
step "Native link permissions (aapt badging)"
for perm in \
  android.permission.INTERNET \
  android.permission.ACCESS_NETWORK_STATE \
  android.permission.BLUETOOTH \
  android.permission.BLUETOOTH_CONNECT \
  android.permission.BLUETOOTH_ADVERTISE; do
  if printf '%s\n' "$BADGING" | grep -q "uses-permission: name='$perm'"; then
    ok "permission present: $perm"
  else
    bad "permission missing from APK manifest: $perm"
  fi
done
if printf '%s\n' "$BADGING" | grep -q 'BLUETOOTH_SCAN'; then
  bad "BLUETOOTH_SCAN is requested — JieQi only talks to already-paired devices, remove it from the manifest"
else
  ok "BLUETOOTH_SCAN not requested (paired devices only, no location-flagged scan permission)"
fi

# ---------------------------------------------------------------------------------------------
# 4. Signature
# ---------------------------------------------------------------------------------------------
step "Signature (apksigner verify --print-certs)"
JAVA_FOUND=0
if [[ -n "${JAVA_HOME:-}" && -x "${JAVA_HOME}/bin/java" ]]; then
  JAVA_FOUND=1
elif [[ -f "$ROOT/scripts/java-home.sh" ]]; then
  # Reuse the project's JDK discovery (Homebrew / Android Studio JBR / system java), same as the release build.
  # shellcheck source=./java-home.sh
  if source "$ROOT/scripts/java-home.sh" && resolve_java_home >/dev/null 2>&1; then JAVA_FOUND=1; fi
fi
if [[ "$JAVA_FOUND" -eq 0 ]]; then
  if [[ -x /usr/libexec/java_home ]]; then
    JAVA_HOME="$(/usr/libexec/java_home 2>/dev/null || true)"
    [[ -n "$JAVA_HOME" && -x "$JAVA_HOME/bin/java" ]] && JAVA_FOUND=1
  fi
fi
if [[ "$JAVA_FOUND" -eq 1 ]]; then
  echo "  JAVA_HOME = $JAVA_HOME"
  SIG_OUT="$(PATH="$JAVA_HOME/bin:$PATH" "$APKSIGNER" verify --print-certs "$APK" 2>&1)" || {
    printf '%s\n' "$SIG_OUT" | sed 's/^/  /' >&2
    die "apksigner verification FAILED for $APK_ABS (unsigned, tampered, or unreadable APK)."
  }
else
  SIG_OUT="$("$APKSIGNER" verify --print-certs "$APK" 2>&1)" || {
    printf '%s\n' "$SIG_OUT" | sed 's/^/  /' >&2
    die "apksigner verification failed. If it reports a missing Java runtime, install a JDK 17+ or set JAVA_HOME."
  }
fi
printf '%s\n' "$SIG_OUT" | sed 's/^/  /'
SIGNER_COUNT="$(printf '%s\n' "$SIG_OUT" | grep -c 'certificate DN:' || true)"
if [[ "$SIGNER_COUNT" -ge 1 ]]; then
  ok "signature verified ($SIGNER_COUNT signer certificate(s))"
else
  bad "apksigner exited 0 but printed no signer certificate — treating as unverified"
fi
if [[ -n "$EXPECT_CERT_SHA256" ]]; then
  CERT_MATCH=0
  EXPECT_CERT_LC="$(printf '%s' "$EXPECT_CERT_SHA256" | tr '[:upper:]' '[:lower:]')"
  while IFS= read -r digest; do
    digest_lc="$(printf '%s' "$digest" | tr '[:upper:]' '[:lower:]')"
    if [[ "$digest_lc" == "$EXPECT_CERT_LC" ]]; then CERT_MATCH=1; fi
  done < <(printf '%s\n' "$SIG_OUT" | sed -n 's/.*certificate SHA-256 digest: *//p')
  if [[ "$CERT_MATCH" -eq 1 ]]; then ok "signer certificate SHA-256 matches EXPECT_CERT_SHA256"; else bad "no signer certificate SHA-256 matches EXPECT_CERT_SHA256 ($EXPECT_CERT_SHA256)"; fi
fi

# ---------------------------------------------------------------------------------------------
# 5. APK contents / web bundle
# ---------------------------------------------------------------------------------------------
step "APK contents (assets/www)"
command -v unzip >/dev/null 2>&1 || die "unzip not found; it is required to list and inspect assets/www inside the APK."
ZIP_LIST="$(unzip -l "$APK" 2>&1)" || { printf '%s\n' "$ZIP_LIST" | sed 's/^/  /' >&2; die "unzip could not list $APK_ABS"; }
WWW_COUNT="$(printf '%s\n' "$ZIP_LIST" | grep -cE ' assets/www/' || true)"
if [[ "$WWW_COUNT" -gt 0 ]]; then
  ok "assets/www entries in APK: $WWW_COUNT"
else
  bad "APK has no assets/www entries — expected a Cordova web bundle"
fi
echo "  key web resources:"
printf '%s\n' "$ZIP_LIST" | awk '$4 ~ "^assets/www/(index\\.html|assets/[^/]+\\.(js|css)|cordova\\.js)$" { printf "    %10s  %s\n", $1, $4 }' | head -n 40
if printf '%s\n' "$ZIP_LIST" | grep -qE ' assets/www/index\.html$'; then
  ok "assets/www/index.html present"
else
  bad "assets/www/index.html missing"
fi
if printf '%s\n' "$ZIP_LIST" | grep -qE ' assets/www/cordova\.js$'; then
  ok "assets/www/cordova.js present"
else
  bad "assets/www/cordova.js missing — native back/pause/exit bridge would never load"
fi
if unzip -p "$APK" assets/www/index.html 2>/dev/null | grep -q 'cordova.js'; then
  ok "index.html loads the Cordova JS bridge (native back/pause/exit wiring)"
else
  bad "assets/www/index.html never loads cordova.js — the packaged app would miss hardware-back handling"
fi
JS_COUNT="$(printf '%s\n' "$ZIP_LIST" | awk '$4 ~ /^assets\/www\/assets\/.*\.js$/ { n++ } END { print n + 0 }')"
if [[ "$JS_COUNT" -gt 0 ]]; then
  ok "JS bundle(s) under assets/www/assets: $JS_COUNT"
else
  bad "no JS bundle under assets/www/assets/*.js — the Cordova web payload looks incomplete"
fi

# The 1.10 link transport is Java code inside the APK, not only web copy: its class must be in a dex.
DEX_HAS_LINK_PLUGIN=0
while IFS= read -r dex; do
  [[ -n "$dex" ]] || continue
  # grep -c reads the whole dex (no SIGPIPE for unzip under pipefail); -a treats the dex as text.
  DEX_HITS="$(unzip -p "$APK" "$dex" 2>/dev/null | grep -a -c 'com/jieqi/link/JieqiLinkPlugin' || true)"
  if [[ "${DEX_HITS:-0}" -gt 0 ]]; then DEX_HAS_LINK_PLUGIN=1; break; fi
done < <(printf '%s\n' "$ZIP_LIST" | awk '$4 ~ /^classes.*\.dex$/ { print $4 }')
if [[ "$DEX_HAS_LINK_PLUGIN" -eq 1 ]]; then
  ok "native link plugin compiled into the APK (com.jieqi.link.JieqiLinkPlugin)"
else
  bad "native link plugin class not found in classes*.dex — the APK would ship without LAN/Bluetooth transport"
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/jieqi-verify.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT
if unzip -q "$APK" 'assets/www/*' -d "$TMP_DIR" >/dev/null 2>&1; then
  WWW_DIR="$TMP_DIR/assets/www"
  SHIPPED_TEXT_FILES=()
  [[ -f "$WWW_DIR/index.html" ]] && SHIPPED_TEXT_FILES+=("$WWW_DIR/index.html")
  while IFS= read -r f; do SHIPPED_TEXT_FILES+=("$f"); done < <(find "$WWW_DIR/assets" -maxdepth 2 -type f \( -name '*.js' -o -name '*.css' -o -name '*.html' \) 2>/dev/null | sort)
  if [[ ${#SHIPPED_TEXT_FILES[@]} -eq 0 ]]; then
    bad "could not extract index.html / JS from assets/www for content checks"
  else
    # Content checks run against the text files the APK actually ships (index.html + JS/CSS bundles).
    bundle_contains() {
      local needle="$1"
      grep -qaF -- "$needle" "${SHIPPED_TEXT_FILES[@]}" 2>/dev/null
    }
    if [[ -n "$EXPECT_VERSION" ]]; then
      if bundle_contains "$EXPECT_VERSION"; then
        ok "version string '$EXPECT_VERSION' present in shipped web bundle"
      else
        bad "version string '$EXPECT_VERSION' not found in assets/www index.html / JS bundle — the APK may contain a stale web build"
      fi
    fi
    IFS=',' read -r -a REQUIRED_STRINGS <<< "$EXPECT_STRINGS"
    for raw in "${REQUIRED_STRINGS[@]}"; do
      s="$(printf '%s' "$raw" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"
      [[ -n "$s" ]] || continue
      if bundle_contains "$s"; then
        ok "copy present in web bundle: \"$s\""
      else
        bad "expected copy missing from web bundle: \"$s\" (set EXPECT_STRINGS to override the default list)"
      fi
    done
  fi
else
  bad "could not extract assets/www from the APK for content checks"
fi

# ---------------------------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------------------------
step "Summary"
if [[ "$FAILED" -eq 0 ]]; then
  printf '  %sPASS%s  %s — versionName/versionCode %s/%s, %s MB, sha256 %s\n' \
    "$C_OK" "$C_OFF" "$APK_BASE" "${VER_NAME:-?}" "${VER_CODE:-?}" "$SIZE_MB" "$SHA256"
  exit 0
fi
printf '  %sFAIL%s  %s — %d check(s) failed\n' "$C_BAD" "$C_OFF" "$APK_BASE" "$FAILED" >&2
exit 1
