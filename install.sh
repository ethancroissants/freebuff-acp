#!/usr/bin/env sh
# Install Freebuff's local OpenAI-compatible API alongside the official
# `freebuff` npm package.
#
# This does not replace the official CLI: it keeps (or installs) the npm
# `freebuff`, shares its login/config, and adds a `freebuff-openai` command that
# serves every Freebuff model to any OpenAI client.
#
# One command:
#   curl -fsSL https://raw.githubusercontent.com/<owner>/<repo>/main/install.sh \
#     | sh -s -- <owner>/<repo> [ref]
#
# Environment overrides:
#   FREEBUFF_OPENAI_HOME  checkout directory (default ~/.local/share/freebuff-openai)
#   FREEBUFF_BIN_DIR      where freebuff-openai is written (default: npm global bin)
#   FREEBUFF_SOURCE_DIR   use an existing checkout instead of cloning
#   FREEBUFF_REPO / FREEBUFF_REF  alternative to positional arguments
set -eu

REPO="${1:-${FREEBUFF_REPO:-}}"
REF="${2:-${FREEBUFF_REF:-main}}"
DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
INSTALL_DIR="${FREEBUFF_OPENAI_HOME:-${FREEBUFF_ACP_HOME:-$DATA_HOME/freebuff-openai}}"
BIN_DIR="${FREEBUFF_BIN_DIR:-}"
BUN_VERSION="1.3.14"

say() { printf '%s\n' "$*" >&2; }
die() { say "error: $*"; exit 1; }

need() {
  command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

need git
need curl
need npm

# Bun is the runtime this checkout runs on.
if ! command -v bun >/dev/null 2>&1; then
  say "Installing Bun $BUN_VERSION..."
  curl -fsSL https://bun.sh/install | bash -s "bun-v$BUN_VERSION"
  PATH="$HOME/.bun/bin:$PATH"
  export PATH
  command -v bun >/dev/null 2>&1 || die "Bun installation failed"
fi

# Editors launch commands with a minimal PATH; resolve Bun now and put its
# directory ahead of PATH in the launcher.
BUN_DIR=$(dirname "$(command -v bun)")

if [ -z "$BIN_DIR" ]; then
  npm_prefix=$(npm prefix -g 2>/dev/null || true)
  [ -n "$npm_prefix" ] || die "could not determine npm's global prefix"
  BIN_DIR="$npm_prefix/bin"
fi
mkdir -p "$BIN_DIR"

# Keep the npm-installed official CLI: it owns login, config and the keychain
# entry the local server reuses. Replace only the source launcher an earlier
# version of this installer wrote in its place.
freebuff_path=$(command -v freebuff 2>/dev/null || true)
if [ -n "$freebuff_path" ] && grep -q 'cli/src/entry.ts' "$freebuff_path" 2>/dev/null; then
  say "Replacing the source launcher with the official freebuff npm package..."
  rm -f "$freebuff_path" 2>/dev/null || true
  npm uninstall -g freebuff >&2 || true
  freebuff_path=""
fi
if [ -z "$freebuff_path" ]; then
  say "Installing the official freebuff npm package (for login and config)..."
  npm install -g freebuff >&2
fi

# Public client configuration. The official binary bakes these in; a source
# checkout must supply them while generating bundled agents, because the agent
# modules validate the environment when imported.
: "${NEXT_PUBLIC_CB_ENVIRONMENT:=prod}"
: "${NEXT_PUBLIC_CODEBUFF_APP_URL:=https://www.codebuff.com}"
: "${NEXT_PUBLIC_FREEBUFF_APP_URL:=https://freebuff.com}"
: "${NEXT_PUBLIC_SUPPORT_EMAIL:=support@freebuff.com}"
: "${NEXT_PUBLIC_POSTHOG_API_KEY:=local-build}"
: "${NEXT_PUBLIC_POSTHOG_HOST_URL:=https://us.i.posthog.com}"
: "${NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY:=local-build}"
: "${NEXT_PUBLIC_STRIPE_CUSTOMER_PORTAL:=https://billing.stripe.com/p/login/test}"
: "${NEXT_PUBLIC_WEB_PORT:=3000}"
export NEXT_PUBLIC_CB_ENVIRONMENT NEXT_PUBLIC_CODEBUFF_APP_URL \
  NEXT_PUBLIC_FREEBUFF_APP_URL NEXT_PUBLIC_SUPPORT_EMAIL \
  NEXT_PUBLIC_POSTHOG_API_KEY NEXT_PUBLIC_POSTHOG_HOST_URL \
  NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY NEXT_PUBLIC_STRIPE_CUSTOMER_PORTAL \
  NEXT_PUBLIC_WEB_PORT

# Fetch the source (or use one already checked out).
if [ -n "${FREEBUFF_SOURCE_DIR:-}" ]; then
  SRC="$FREEBUFF_SOURCE_DIR"
  [ -f "$SRC/cli/src/entry.ts" ] || die "not a Freebuff checkout: $SRC"
else
  [ -n "$REPO" ] || die "usage: install.sh <owner/repo> [ref]"
  say "Downloading $REPO ($REF)..."
  tmp="$INSTALL_DIR.tmp.$$"
  rm -rf "$tmp"
  mkdir -p "$(dirname "$INSTALL_DIR")"
  git clone --depth 1 --branch "$REF" "https://github.com/$REPO.git" "$tmp" >&2
  rm -rf "$INSTALL_DIR"
  mv "$tmp" "$INSTALL_DIR"
  SRC="$INSTALL_DIR"

  # An earlier version installed a full replacement checkout here; remove it
  # now that the official CLI is back in place.
  for old in "$DATA_HOME/freebuff"; do
    if [ "$old" != "$INSTALL_DIR" ] && [ -f "$old/cli/src/acp/serve.ts" ]; then
      rm -rf "$old"
    fi
  done
fi

say "Installing dependencies..."
( cd "$SRC" && bun install --frozen-lockfile >&2 )

say "Generating bundled agents..."
( cd "$SRC" && bun run --cwd cli prebuild:agents >&2 )

cat > "$BIN_DIR/freebuff-openai" <<EOF
#!/usr/bin/env sh
PATH="$BUN_DIR:\$PATH"
export PATH
if ! command -v bun >/dev/null 2>&1; then
  echo "error: bun was not found at $BUN_DIR (or on PATH); reinstall Bun or rerun install.sh" >&2
  exit 127
fi
exec bun "$SRC/cli/src/entry.ts" --serve "\$@"
EOF
chmod +x "$BIN_DIR/freebuff-openai"
OPENAI_CMD="$BIN_DIR/freebuff-openai"

# An earlier version installed a stdio ACP agent. The local OpenAI-compatible
# API replaces it; remove only the launcher that points at any Freebuff
# checkout.
if [ -f "$BIN_DIR/freebuff-acp" ] && grep -q 'cli/src/entry.ts' "$BIN_DIR/freebuff-acp" 2>/dev/null; then
  rm -f "$BIN_DIR/freebuff-acp"
fi

# Editors launch commands with their own PATH, which often omits npm's global
# bin. When that directory is not on PATH, also expose the same launcher from
# the first PATH entry we can write to.
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    old_ifs=$IFS
    IFS=:
    for dir in $PATH; do
      [ -n "$dir" ] || continue
      [ -d "$dir" ] || continue
      [ -w "$dir" ] || continue
      if ln -sf "$BIN_DIR/freebuff-openai" "$dir/freebuff-openai" 2>/dev/null; then
        OPENAI_CMD="$dir/freebuff-openai"
        break
      fi
    done
    IFS=$old_ifs
    ;;
esac

say ""
say "Installed the Freebuff OpenAI-compatible API from $SRC"
say "  freebuff        $(command -v freebuff || echo 'not found') (official npm CLI)"
say "  freebuff-openai $OPENAI_CMD"
say ""
say "Sign in once (shared with the official CLI when it has a login):"
say "  freebuff login"
say "or, if the server reports no login found:"
say "  $OPENAI_CMD --login"
say ""
say "Start the local API (leave it running):"
say "  $OPENAI_CMD"
say ""
say "Point any OpenAI client at it:"
say "  Base URL     http://127.0.0.1:20128/v1"
say "  API key      freebuff   (any placeholder; the local login is used)"
say "  Models       GET http://127.0.0.1:20128/v1/models"
say "  Port/host    --port 20128 --host 127.0.0.1"
say ""
say "The command must stay running while the client uses it."
