#!/usr/bin/env sh
# Install the Freebuff build from this repository, replacing an existing
# npm-installed `freebuff`, and add the `freebuff` and `freebuff-acp` commands.
#
# One command:
#   curl -fsSL https://raw.githubusercontent.com/<owner>/<repo>/main/install.sh \
#     | sh -s -- <owner>/<repo> [ref]
#
# Environment overrides:
#   FREEBUFF_HOME        checkout directory (default ~/.local/share/freebuff)
#   FREEBUFF_BIN_DIR     where the commands are written (default: npm's global
#                        bin, else ~/.local/bin)
#   FREEBUFF_SOURCE_DIR  use an existing checkout instead of cloning
#   FREEBUFF_REPO / FREEBUFF_REF  alternative to positional arguments
set -eu

REPO="${1:-${FREEBUFF_REPO:-}}"
REF="${2:-${FREEBUFF_REF:-main}}"
DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
INSTALL_DIR="${FREEBUFF_HOME:-$DATA_HOME/freebuff}"
BIN_DIR="${FREEBUFF_BIN_DIR:-}"
BUN_VERSION="1.3.14"

say() { printf '%s\n' "$*" >&2; }
die() { say "error: $*"; exit 1; }

need() {
  command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

need git
need curl

# Bun is the runtime this checkout runs on.
if ! command -v bun >/dev/null 2>&1; then
  say "Installing Bun $BUN_VERSION..."
  curl -fsSL https://bun.sh/install | bash -s "bun-v$BUN_VERSION"
  PATH="$HOME/.bun/bin:$PATH"
  export PATH
  command -v bun >/dev/null 2>&1 || die "Bun installation failed"
fi

# ACP clients often launch commands with a minimal PATH; resolve Bun now and
# put its directory ahead of PATH in the launchers.
BUN_DIR=$(dirname "$(command -v bun)")

# Public client configuration the CLI and its bundled agents require. An
# installed binary bakes these in at build time; a source setup must supply
# them while generating bundled agents as well as at runtime, because the
# agent modules validate the environment when they are imported.
: "${NEXT_PUBLIC_CB_ENVIRONMENT:=prod}"
: "${NEXT_PUBLIC_CODEBUFF_APP_URL:=https://freebuff.com}"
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
fi

say "Installing dependencies..."
( cd "$SRC" && bun install --frozen-lockfile >&2 )

say "Generating bundled agents..."
( cd "$SRC" && bun run --cwd cli prebuild:agents >&2 )

# Write the commands where an existing `freebuff` is found first, so the new
# build actually replaces it. Prefer npm's global bin when npm is present.
if [ -z "${FREEBUFF_BIN_DIR:-}" ]; then
  BIN_DIR=""
  if command -v npm >/dev/null 2>&1; then
    npm_prefix=$(npm prefix -g 2>/dev/null || true)
    [ -n "$npm_prefix" ] && BIN_DIR="$npm_prefix/bin"
  fi
  [ -n "$BIN_DIR" ] || BIN_DIR="$HOME/.local/bin"
fi
mkdir -p "$BIN_DIR"

# Remove the previous npm package only after the new checkout is usable.
if command -v npm >/dev/null 2>&1; then
  npm uninstall -g freebuff >/dev/null 2>&1 || true
fi
mkdir -p "$BIN_DIR"

# Public client configuration the CLI requires when it runs from source.
# An installed binary has these baked in at build time; a source checkout does
# not, so the launchers supply them unless the user already set them.
write_launcher() {
  target="$1"
  shift
  cat > "$target" <<EOF
#!/usr/bin/env sh
PATH="$BUN_DIR:\$PATH"
export PATH
: "\${NEXT_PUBLIC_CB_ENVIRONMENT:=prod}"
: "\${NEXT_PUBLIC_CODEBUFF_APP_URL:=https://freebuff.com}"
: "\${NEXT_PUBLIC_FREEBUFF_APP_URL:=https://freebuff.com}"
: "\${NEXT_PUBLIC_SUPPORT_EMAIL:=support@freebuff.com}"
: "\${NEXT_PUBLIC_POSTHOG_API_KEY:=local-build}"
: "\${NEXT_PUBLIC_POSTHOG_HOST_URL:=https://us.i.posthog.com}"
: "\${NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY:=local-build}"
: "\${NEXT_PUBLIC_STRIPE_CUSTOMER_PORTAL:=https://billing.stripe.com/p/login/test}"
: "\${NEXT_PUBLIC_WEB_PORT:=3000}"
export NEXT_PUBLIC_CB_ENVIRONMENT NEXT_PUBLIC_CODEBUFF_APP_URL \\
  NEXT_PUBLIC_FREEBUFF_APP_URL NEXT_PUBLIC_SUPPORT_EMAIL \\
  NEXT_PUBLIC_POSTHOG_API_KEY NEXT_PUBLIC_POSTHOG_HOST_URL \\
  NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY NEXT_PUBLIC_STRIPE_CUSTOMER_PORTAL \\
  NEXT_PUBLIC_WEB_PORT
exec bun "$SRC/cli/src/entry.ts" $* "\$@"
EOF
  chmod +x "$target"
}

write_launcher "$BIN_DIR/freebuff"
write_launcher "$BIN_DIR/freebuff-acp" --acp

say ""
say "Installed Freebuff from $SRC"
say "  freebuff       (TUI)"
say "  freebuff-acp   (ACP over stdio)"
say "Commands are in $BIN_DIR; add it to PATH if it is not already there."
