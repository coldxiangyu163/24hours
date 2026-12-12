#!/usr/bin/env bash
set -euo pipefail

# Cross-platform GitHub Release installer for 24hours (Linux & macOS).
# Artifact naming aligns with electron-builder.yml and .github/workflows/release.yml:
#   - Linux AppImage: 24hours-<ver>-linux-<x86_64|arm64>.AppImage
#   - Linux deb:      24hours-<ver>-linux-<amd64|arm64>.deb
#   - macOS:          24hours-<ver>-mac-<arm64|x64>.dmg | .zip
#   - Checksums:      SHA256SUMS.txt

DEFAULT_REPO="coldxiangyu163/24hours"
REPO="${TWENTYFOUR_REPO:-$DEFAULT_REPO}"
VERSION="${TWENTYFOUR_VERSION:-latest}"
FORMAT="${TWENTYFOUR_FORMAT:-}"
INSTALL_DIR="${TWENTYFOUR_INSTALL_DIR:-}"
OVERRIDE_OS="${TWENTYFOUR_INSTALL_OS:-}"
OVERRIDE_ARCH="${TWENTYFOUR_INSTALL_ARCH:-}"
DRY_RUN=0
VERIFY_CHECKSUM=1

usage() {
  cat <<'EOF'
Usage: install.sh [OPTIONS]

Download and verify a 24hours GitHub Release package for Linux or macOS.

Options:
  --version <ver|latest>   Release version (e.g. 0.1.0, v0.1.0, or latest; default: latest)
  --repo <owner/repo>      GitHub repository slug (default: $TWENTYFOUR_REPO or coldxiangyu163/24hours)
  --format <fmt>           Package format: Linux (AppImage, deb) | macOS (dmg, zip)
  --install-dir <dir>      Target directory (default: ~/.local/bin for AppImage, ~/Downloads otherwise)
  --os <linux|mac>         Override detected OS (or env TWENTYFOUR_INSTALL_OS)
  --arch <x64|arm64>       Override detected CPU architecture (or env TWENTYFOUR_INSTALL_ARCH)
  --dry-run                Print resolved asset & URLs without network requests or file writes
  --no-verify              Skip SHA-256 verification against SHA256SUMS.txt
  -h, --help               Show this help message

Examples:
  bash scripts/install.sh --dry-run --version 0.1.0
  bash scripts/install.sh --repo coldxiangyu163/24hours --version v0.1.0 --format deb
  TWENTYFOUR_REPO=coldxiangyu163/24hours bash scripts/install.sh --os mac --arch arm64 --format dmg --dry-run
EOF
}

die() {
  echo "Error: $*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)
      [[ $# -ge 2 ]] || die "--version requires a value"
      VERSION="$2"
      shift 2
      ;;
    --version=*)
      VERSION="${1#*=}"
      shift
      ;;
    --repo)
      [[ $# -ge 2 ]] || die "--repo requires a value"
      REPO="$2"
      shift 2
      ;;
    --repo=*)
      REPO="${1#*=}"
      shift
      ;;
    --format)
      [[ $# -ge 2 ]] || die "--format requires a value"
      FORMAT="$2"
      shift 2
      ;;
    --format=*)
      FORMAT="${1#*=}"
      shift
      ;;
    --install-dir)
      [[ $# -ge 2 ]] || die "--install-dir requires a value"
      INSTALL_DIR="$2"
      shift 2
      ;;
    --install-dir=*)
      INSTALL_DIR="${1#*=}"
      shift
      ;;
    --os)
      [[ $# -ge 2 ]] || die "--os requires a value"
      OVERRIDE_OS="$2"
      shift 2
      ;;
    --os=*)
      OVERRIDE_OS="${1#*=}"
      shift
      ;;
    --arch)
      [[ $# -ge 2 ]] || die "--arch requires a value"
      OVERRIDE_ARCH="$2"
      shift 2
      ;;
    --arch=*)
      OVERRIDE_ARCH="${1#*=}"
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --no-verify)
      VERIFY_CHECKSUM=0
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown option: $1 (use --help for usage)"
      ;;
  esac
done

normalize_os() {
  local raw="${1:-$(uname -s)}"
  local lower
  lower="$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]')"
  case "$lower" in
    linux)
      printf 'linux'
      ;;
    darwin|mac|macos|osx)
      printf 'mac'
      ;;
    *)
      die "Unsupported OS '${raw}'. Expected linux or darwin/mac (for Windows use scripts/install.ps1)."
      ;;
  esac
}

normalize_arch() {
  local raw="${1:-$(uname -m)}"
  local lower
  lower="$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]')"
  case "$lower" in
    x86_64|amd64|x64)
      printf 'x64'
      ;;
    arm64|aarch64)
      printf 'arm64'
      ;;
    *)
      die "Unsupported architecture '${raw}'. Supported release architectures: x64, arm64."
      ;;
  esac
}

normalize_format() {
  local target_os="$1"
  local raw="$2"
  if [[ -z "$raw" ]]; then
    if [[ "$target_os" == "linux" ]]; then
      printf 'AppImage'
    else
      printf 'dmg'
    fi
    return
  fi

  local lower
  lower="$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]')"
  if [[ "$target_os" == "linux" ]]; then
    case "$lower" in
      appimage) printf 'AppImage' ;;
      deb) printf 'deb' ;;
      *) die "Unsupported format '${raw}' for Linux. Supported formats: AppImage, deb." ;;
    esac
  else
    case "$lower" in
      dmg) printf 'dmg' ;;
      zip) printf 'zip' ;;
      *) die "Unsupported format '${raw}' for macOS. Supported formats: dmg, zip." ;;
    esac
  fi
}

resolve_asset_arch() {
  local target_os="$1"
  local target_arch="$2"
  local target_format="$3"
  if [[ "$target_os" == "linux" && "$target_arch" == "x64" ]]; then
    case "$target_format" in
      AppImage) printf 'x86_64' ;;
      deb) printf 'amd64' ;;
      *) printf '%s' "$target_arch" ;;
    esac
  else
    printf '%s' "$target_arch"
  fi
}

validate_repo() {
  local slug="$1"
  if [[ ! "$slug" =~ ^[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9._-]+$ ]] || [[ "$slug" == *".."* ]] || [[ "${slug#*/}" == "." ]]; then
    die "Invalid --repo '${slug}'. Expected GitHub '<owner>/<repo>' format."
  fi
}

validate_version() {
  local ver="$1"
  if [[ "$ver" == "latest" ]]; then
    return
  fi
  if [[ ! "$ver" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$ ]]; then
    die "Invalid --version '${ver}'. Expected 'latest' or semver (e.g. 0.1.0 or v0.1.0)."
  fi
}

print_macos_unlock_notice() {
  cat <<'EOF'
macOS unsigned build notice:
  Release packages are currently unsigned. If macOS Gatekeeper blocks opening 24hours.app, run:
    xattr -cr "/Applications/24hours.app"
  Then open 24hours again (or Right-click -> Open).
EOF
}

resolve_latest_tag() {
  local repo_slug="$1"
  local effective_url=""
  if command -v curl >/dev/null 2>&1; then
    effective_url="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/${repo_slug}/releases/latest" 2>/dev/null || true)"
    if [[ "$effective_url" == */releases/tag/* ]]; then
      printf '%s' "${effective_url##*/releases/tag/}"
      return
    fi
    local api_json
    api_json="$(curl -fsSL -H 'Accept: application/vnd.github+json' "https://api.github.com/repos/${repo_slug}/releases/latest")"
    local tag
    tag="$(printf '%s' "$api_json" | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
    [[ -n "$tag" ]] || die "Could not determine latest release tag from GitHub Releases for ${repo_slug}."
    printf '%s' "$tag"
    return
  fi
  die "curl is required to resolve the latest release from GitHub."
}

download_file() {
  local url="$1"
  local dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fL --retry 3 --retry-delay 2 -o "$dest" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    die "Either curl or wget is required to download release artifacts."
  fi
}

compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    die "sha256sum or shasum is required to verify SHA256SUMS.txt (or pass --no-verify)."
  fi
}

verify_asset_checksum() {
  local checksums_file="$1"
  local asset_name="$2"
  local asset_file="$3"

  local expected=""
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ -n "$line" ]] || continue
    local hash name
    hash="${line%%[[:space:]]*}"
    name="${line#*"$hash"}"
    name="${name#"${name%%[![:space:]]*}"}"
    name="${name#\*}"
    if [[ "$name" == "$asset_name" ]]; then
      expected="$(printf '%s' "$hash" | tr '[:upper:]' '[:lower:]')"
      break
    fi
  done < "$checksums_file"

  [[ -n "$expected" ]] || die "Asset '${asset_name}' not found in SHA256SUMS.txt."
  local actual
  actual="$(compute_sha256 "$asset_file" | tr '[:upper:]' '[:lower:]')"
  if [[ "$actual" != "$expected" ]]; then
    die "SHA-256 checksum mismatch for ${asset_name} (expected ${expected}, got ${actual})."
  fi
}

validate_repo "$REPO"
validate_version "$VERSION"

TARGET_OS="$(normalize_os "$OVERRIDE_OS")"
TARGET_ARCH="$(normalize_arch "$OVERRIDE_ARCH")"
TARGET_FORMAT="$(normalize_format "$TARGET_OS" "$FORMAT")"
ASSET_ARCH="$(resolve_asset_arch "$TARGET_OS" "$TARGET_ARCH" "$TARGET_FORMAT")"

if [[ -z "$INSTALL_DIR" ]]; then
  if [[ "$TARGET_OS" == "linux" && "$TARGET_FORMAT" == "AppImage" ]]; then
    INSTALL_DIR="${HOME}/.local/bin"
  else
    INSTALL_DIR="${HOME}/Downloads"
  fi
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  if [[ "$VERSION" == "latest" ]]; then
    TAG="latest"
    RESOLVED_VERSION="<latest>"
    ASSET_NAME="24hours-<version>-${TARGET_OS}-${ASSET_ARCH}.${TARGET_FORMAT}"
    DOWNLOAD_URL="https://github.com/${REPO}/releases/download/<tag>/${ASSET_NAME}"
    CHECKSUMS_URL="https://github.com/${REPO}/releases/latest/download/SHA256SUMS.txt"
    RELEASE_API_URL="https://api.github.com/repos/${REPO}/releases/latest"
  else
    RESOLVED_VERSION="${VERSION#v}"
    TAG="v${RESOLVED_VERSION}"
    ASSET_NAME="24hours-${RESOLVED_VERSION}-${TARGET_OS}-${ASSET_ARCH}.${TARGET_FORMAT}"
    DOWNLOAD_URL="https://github.com/${REPO}/releases/download/${TAG}/${ASSET_NAME}"
    CHECKSUMS_URL="https://github.com/${REPO}/releases/download/${TAG}/SHA256SUMS.txt"
    RELEASE_API_URL=""
  fi

  echo "DRY_RUN=true"
  echo "REPO=${REPO}"
  echo "OS=${TARGET_OS}"
  echo "ARCH=${TARGET_ARCH}"
  echo "FORMAT=${TARGET_FORMAT}"
  echo "TAG=${TAG}"
  echo "VERSION=${RESOLVED_VERSION}"
  echo "ASSET=${ASSET_NAME}"
  echo "DOWNLOAD_URL=${DOWNLOAD_URL}"
  echo "CHECKSUMS_URL=${CHECKSUMS_URL}"
  if [[ -n "$RELEASE_API_URL" ]]; then
    echo "RELEASE_API_URL=${RELEASE_API_URL}"
  fi
  echo "VERIFY_CHECKSUM=${VERIFY_CHECKSUM}"
  echo "INSTALL_DIR=${INSTALL_DIR}"
  if [[ "$TARGET_OS" == "mac" ]]; then
    echo ""
    print_macos_unlock_notice
  fi
  exit 0
fi

if [[ "$TARGET_OS" == "linux" && "$TARGET_FORMAT" == "AppImage" ]]; then
  if [[ -e "$INSTALL_DIR/24hours" && ! -L "$INSTALL_DIR/24hours" ]]; then
    echo "Refusing to replace non-symlink launcher: $INSTALL_DIR/24hours" >&2
    exit 1
  fi
fi

if [[ "$VERSION" == "latest" ]]; then
  TAG="$(resolve_latest_tag "$REPO")"
  validate_version "$TAG"
  RESOLVED_VERSION="${TAG#v}"
  TAG="v${RESOLVED_VERSION}"
else
  RESOLVED_VERSION="${VERSION#v}"
  TAG="v${RESOLVED_VERSION}"
fi

ASSET_NAME="24hours-${RESOLVED_VERSION}-${TARGET_OS}-${ASSET_ARCH}.${TARGET_FORMAT}"
DOWNLOAD_URL="https://github.com/${REPO}/releases/download/${TAG}/${ASSET_NAME}"
CHECKSUMS_URL="https://github.com/${REPO}/releases/download/${TAG}/SHA256SUMS.txt"

TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

ASSET_TMP="${TMP_DIR}/${ASSET_NAME}"
echo "Downloading ${DOWNLOAD_URL} ..."
download_file "$DOWNLOAD_URL" "$ASSET_TMP"

if [[ "$VERIFY_CHECKSUM" -eq 1 ]]; then
  CHECKSUMS_TMP="${TMP_DIR}/SHA256SUMS.txt"
  echo "Downloading ${CHECKSUMS_URL} ..."
  download_file "$CHECKSUMS_URL" "$CHECKSUMS_TMP"
  verify_asset_checksum "$CHECKSUMS_TMP" "$ASSET_NAME" "$ASSET_TMP"
  echo "SHA-256 verified for ${ASSET_NAME}."
fi

mkdir -p "$INSTALL_DIR"
DEST_PATH="${INSTALL_DIR}/${ASSET_NAME}"
mv -f "$ASSET_TMP" "$DEST_PATH"

if [[ "$TARGET_OS" == "linux" && "$TARGET_FORMAT" == "AppImage" ]]; then
  chmod 0755 "$DEST_PATH"
  LINK_TMP="$(mktemp -d "$INSTALL_DIR/.24hours-install.XXXXXX")"
  trap 'rm -rf "$LINK_TMP"; cleanup' EXIT
  ln -s "$ASSET_NAME" "$LINK_TMP/24hours"
  if [[ -e "$INSTALL_DIR/24hours" && ! -L "$INSTALL_DIR/24hours" ]]; then
    echo "Launcher changed during installation" >&2
    exit 1
  fi
  mv -fT "$LINK_TMP/24hours" "$INSTALL_DIR/24hours"
  echo "Installed AppImage to ${DEST_PATH}"
  echo "Linked launcher at ${INSTALL_DIR}/24hours"
  echo "Run: ${INSTALL_DIR}/24hours"
elif [[ "$TARGET_OS" == "linux" && "$TARGET_FORMAT" == "deb" ]]; then
  echo "Downloaded Debian package to ${DEST_PATH}"
  echo "Install with: sudo apt install \"${DEST_PATH}\""
elif [[ "$TARGET_OS" == "mac" ]]; then
  echo "Downloaded macOS package to ${DEST_PATH}"
  if [[ "$TARGET_FORMAT" == "dmg" ]]; then
    echo "Open the disk image and drag 24hours.app into /Applications:"
    echo "  open \"${DEST_PATH}\""
  else
    echo "Extract the archive and move 24hours.app into /Applications:"
    echo "  ditto -x -k \"${DEST_PATH}\" /Applications"
  fi
  echo ""
  print_macos_unlock_notice
fi
