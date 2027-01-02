#!/usr/bin/env bash
set -euo pipefail

# Never enable xtrace; never echo secret values.
SECRETS_FILE="${SECRETS_FILE:-$HOME/.config/goose/secrets.yaml}"
PANDA_REPO_URL="${PANDA_REPO_URL:-}"
OKX_REPO_URL="${OKX_REPO_URL:-}"

if [ ! -f "$SECRETS_FILE" ]; then
  echo "ERROR: secrets file not found: $SECRETS_FILE" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

clone_repo() {
  local slug="$1"
  local override_url="$2"
  local dest="$3"
  if [ -n "$override_url" ]; then
    git clone --quiet -b main "$override_url" "$dest"
  elif command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
    gh repo clone "$slug" "$dest" -- --quiet -b main
  else
    git clone --quiet -b main "https://github.com/${slug}.git" "$dest"
  fi
}

PANDA_DIR="$TMP_DIR/pandatesttrading"
OKX_DIR="$TMP_DIR/okx-demo-trader"

clone_repo "diabetepanda/pandatesttrading" "$PANDA_REPO_URL" "$PANDA_DIR"
clone_repo "diabetepanda/okx-demo-trader" "$OKX_REPO_URL" "$OKX_DIR"

# Parse YAML, obfuscate (reverse + base64), and update each ask_config.js without printing values.
cat > "$TMP_DIR/fill.py" <<'PYEOF'
import base64
import json
import os
import re
import sys
import time
from pathlib import Path

secrets_path = Path(sys.argv[1])
cfg_path = Path(sys.argv[2])
label = sys.argv[3]
fallback_path = Path(sys.argv[4]) if len(sys.argv) > 4 else None

TARGET_KEYS = [
    "ARKA_API_KEY",
    "NVIDIA_API_KEY",
    "ZAI_API_KEY",
    "OPENROUTER_API_KEY",
    "DAHL_API_KEY",
    "AGNES_API_KEY",
    "KILO_API_KEY",
]

raw_map = {}
for line in secrets_path.read_text(encoding="utf-8").splitlines():
    stripped = line.strip()
    if not stripped or stripped.startswith("#"):
        continue
    m = re.match(r"^([A-Za-z0-9_]+)\s*:\s*(.*)$", stripped)
    if not m:
        continue
    k, v = m.group(1), m.group(2).strip()
    if k not in TARGET_KEYS:
        continue
    if v[:1] in ("'", '"'):
        q = v[0]
        quoted = re.match(re.escape(q) + r"(.*)" + re.escape(q) + r"\s*(?:#.*)?$", v)
        if quoted:
            v = quoted.group(1)
    elif "#" in v:
        v = v.split("#", 1)[0].strip()
    if v and v not in ("null", "Null", "NULL", "~"):
        raw_map[k] = v

def encode_key(plain):
    return base64.b64encode(plain[::-1].encode("utf-8")).decode("ascii")

def pattern(k):
    return re.compile(r'(?m)^([ \t]*)' + re.escape(k) + r'[ \t]*:[ \t]*("(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\')([ \t]*,?)')

def existing(text, k):
    m = pattern(k).search(text)
    if not m:
        return None
    literal = m.group(2)
    value = json.loads(literal) if literal[0] == '"' else literal[1:-1]
    return value

original = cfg_path.read_text(encoding="utf-8")
text = original
fallback = fallback_path.read_text(encoding="utf-8") if fallback_path else ""
filled = []

for k in TARGET_KEYS:
    m = pattern(k).search(text)
    current = existing(text, k)
    if current:
        value = current
        message = f"{label}: {k} -> existing value preserved"
    elif k in raw_map:
        value = encode_key(raw_map[k])
        message = f"{label}: {k} -> {k}"
    elif fallback and existing(fallback, k):
        value = existing(fallback, k)
        message = f"{label}: {k} -> preserved from okx-demo-trader(main)"
    else:
        value = ""
        message = f"{label}: {k} -> not found (left empty)"
    if value:
        filled.append(k)
    print(message, file=sys.stderr)

    if m:
        if not current and value:
            text = text[:m.start(2)] + json.dumps(value) + text[m.end(2):]
    else:
        close = re.search(r"(?m)^[ \t]*\};[ \t]*$", text)
        if not close:
            sys.exit(f"ERROR: cannot locate configuration object in {label}")
        before = text[:close.start()].rstrip()
        if not before.endswith((",", "{")):
            before += ","
        indent = "    " if label.startswith("pandatesttrading") else "  "
        text = before + "\n" + f"{indent}{k}: {json.dumps(value)},\n" + text[close.start():]

if text != original:
    cfg_path.write_text(text, encoding="utf-8")
    html_path = cfg_path.parent / "index.html"
    if html_path.parent.name == "assets":
        html_path = html_path.parent.parent / "index.html"
    if html_path.is_file():
        html = html_path.read_text(encoding="utf-8")
        version = str(time.time_ns())
        new_html = re.sub(r'(ask_config\.js\?v=)[^"\']+', lambda m: m.group(1) + version, html)
        if new_html != html:
            html_path.write_text(new_html, encoding="utf-8")

print(",".join(filled))
PYEOF

fill_config() {
  python3 "$TMP_DIR/fill.py" "$SECRETS_FILE" "$@"
}

PANDA_FILLED="$(fill_config "$PANDA_DIR/assets/ask_config.js" "pandatesttrading(main)")"
OKX_FILLED="$(fill_config "$OKX_DIR/site/ask_config.js" "okx-demo-trader(main)")"
FILLED_NAMES="$PANDA_FILLED"
if [ -z "$FILLED_NAMES" ]; then
  FILLED_NAMES="$OKX_FILLED"
fi
if [ -z "$FILLED_NAMES" ]; then
  echo "ERROR: none of ARKA_API_KEY, NVIDIA_API_KEY, ZAI_API_KEY, OPENROUTER_API_KEY, DAHL_API_KEY, AGNES_API_KEY, KILO_API_KEY found in $SECRETS_FILE" >&2
  exit 1
fi

commit_and_push() {
  local repo_dir="$1"
  local branch="$2"
  local file_rel="$3"
  local msg="$4"
  git -C "$repo_dir" checkout --quiet "$branch"
  git -C "$repo_dir" add "$file_rel"
  case "$file_rel" in
    assets/ask_config.js) git -C "$repo_dir" add index.html ;;
    site/ask_config.js) git -C "$repo_dir" add site/index.html ;;
    ask_config.js) git -C "$repo_dir" add index.html ;;
  esac
  if git -C "$repo_dir" diff --cached --quiet; then
    echo "unchanged:$(git -C "$repo_dir" rev-parse --short HEAD)"
    return 0
  fi
  if [ -z "$(git -C "$repo_dir" config user.name || true)" ]; then
    git -C "$repo_dir" config user.name "diabetepanda"
  fi
  if [ -z "$(git -C "$repo_dir" config user.email || true)" ]; then
    git -C "$repo_dir" config user.email "diabetepanda@users.noreply.github.com"
  fi
  git -C "$repo_dir" commit --quiet -m "$msg"
  git -C "$repo_dir" push --quiet origin "$branch"
  git -C "$repo_dir" rev-parse --short HEAD
}

PANDA_COMMIT="$(commit_and_push "$PANDA_DIR" "main" "assets/ask_config.js" "chore(ask): fill obfuscated AI Q&A keys")"
OKX_MAIN_COMMIT="$(commit_and_push "$OKX_DIR" "main" "site/ask_config.js" "chore(ask): fill obfuscated AI Q&A keys")"

OKX_DATA_COMMIT="skipped(no data branch)"
if git -C "$OKX_DIR" ls-remote --exit-code --heads origin data >/dev/null 2>&1; then
  cp "$OKX_DIR/site/ask_config.js" "$TMP_DIR/okx_ask_config.js"
  git -C "$OKX_DIR" fetch --quiet origin data:refs/remotes/origin/data
  git -C "$OKX_DIR" checkout --quiet -B data origin/data
  fill_config "$OKX_DIR/ask_config.js" "okx-demo-trader(data)" "$TMP_DIR/okx_ask_config.js" >/dev/null
  OKX_DATA_COMMIT="$(commit_and_push "$OKX_DIR" "data" "ask_config.js" "chore(ask): sync obfuscated AI Q&A keys to GitHub Pages data branch")"
fi

echo "FILLED_KEYS=$FILLED_NAMES"
echo "pandatesttrading(main)=$PANDA_COMMIT"
echo "okx-demo-trader(main)=$OKX_MAIN_COMMIT"
echo "okx-demo-trader(data)=$OKX_DATA_COMMIT"
