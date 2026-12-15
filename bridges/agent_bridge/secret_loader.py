# -*- coding: utf-8 -*-
"""Cross-platform secret loader (environment variables or local secret file).

Replaces OS-specific credential store decryption so the bridge can run on Linux, macOS,
or Windows using standard environment variables or mounted secret files.
"""
from __future__ import annotations

import os
import pathlib


class SecretLoadError(RuntimeError):
    """Raised when a configured secret cannot be resolved or is empty."""


def read_secret(spec: str | pathlib.Path) -> str:
    """Load a secret from an environment variable or a UTF-8 file.

    Accepted formats for ``spec``:
      - ``env:VAR_NAME`` -> reads ``os.environ["VAR_NAME"]``
      - A filesystem path -> reads and strips UTF-8 file content
    """
    raw = str(spec).strip()
    if not raw:
        raise SecretLoadError("empty_secret_spec")
    if raw.startswith("env:"):
        var_name = raw[4:].strip()
        if not var_name:
            raise SecretLoadError("empty_env_var_name")
        value = os.environ.get(var_name, "").strip()
        if not value:
            raise SecretLoadError(f"missing_env_secret:{var_name}")
        return value
    path = pathlib.Path(raw)
    if not path.is_file():
        raise SecretLoadError(f"missing_secret_file:{path.name}")
    try:
        value = path.read_text(encoding="utf-8").strip()
    except OSError as exc:
        raise SecretLoadError(f"unreadable_secret_file:{exc.__class__.__name__}") from exc
    if not value:
        raise SecretLoadError(f"empty_secret_file:{path.name}")
    return value
