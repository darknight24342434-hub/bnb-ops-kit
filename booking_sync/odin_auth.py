# -*- coding: utf-8 -*-
"""PMS (OwlNest) token loader using environment variables or a local secrets file.

Secrets are never committed to source control or printed to logs.
Set ``PMS_IMPORT_TOKEN`` in the environment (or ``.env``) before running uploads.
"""
from __future__ import annotations

import os
import pathlib


class AuthConfigError(RuntimeError):
    """Raised when a required PMS or Worker import token is missing."""


def load_import_token(env_var: str = "PMS_IMPORT_TOKEN", token_file: pathlib.Path | None = None) -> str:
    """Return the Worker booking-import token from env or an optional local file."""
    value = os.environ.get(env_var, "").strip()
    if value:
        return value
    if token_file is not None and token_file.is_file():
        value = token_file.read_text(encoding="utf-8").strip()
        if value:
            return value
    raise AuthConfigError(
        f"Missing booking import token: set environment variable {env_var} "
        "(see .env.example)"
    )
