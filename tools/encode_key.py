#!/usr/bin/env python3
"""Obfuscate or restore an API key: reverse the text, then Base64.

Usage:
  python3 tools/encode_key.py <plaintext>
  python3 tools/encode_key.py --decode <obfuscated>
"""

from __future__ import annotations

import base64
import sys


def encode_key(plain: str) -> str:
    reversed_text = plain[::-1]
    return base64.b64encode(reversed_text.encode("utf-8")).decode("ascii")


def decode_key(obfuscated: str) -> str:
    raw = base64.b64decode(obfuscated.encode("ascii"), validate=True)
    return raw.decode("utf-8")[::-1]


def main(argv: list[str]) -> int:
    if len(argv) == 2 and argv[1] not in {"-h", "--help"}:
        sys.stdout.write(encode_key(argv[1]) + "\n")
        return 0
    if len(argv) == 3 and argv[1] == "--decode":
        sys.stdout.write(decode_key(argv[2]) + "\n")
        return 0
    sys.stderr.write(
        "用法:\n"
        "  python3 tools/encode_key.py <明文>\n"
        "  python3 tools/encode_key.py --decode <混淆字串>\n"
    )
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
