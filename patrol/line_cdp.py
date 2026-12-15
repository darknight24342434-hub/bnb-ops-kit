"""Small, bounded page-only CDP transport; never attach to all Chrome targets.

No cookies, session storage, arbitrary exception bodies or page contents are logged.
"""
from __future__ import annotations

import json
import time
import urllib.request
import urllib.error
import websocket


def list_targets(endpoint: str) -> list[dict]:
    # Discovery is a read: retry one transient timeout, within seven seconds.
    for attempt in range(2):
        try:
            with urllib.request.urlopen(endpoint.rstrip('/') + '/json/list', timeout=3) as response:
                targets = json.load(response)
            if not isinstance(targets, list) or not all(isinstance(t, dict) for t in targets):
                raise ValueError('invalid CDP target list')
            return targets
        except (TimeoutError, urllib.error.URLError) as exc:
            if isinstance(exc, urllib.error.HTTPError) and exc.code < 500:
                raise
            if attempt:
                raise
            time.sleep(0.25)
    raise AssertionError('unreachable')


def evaluate_target(target: dict, expression: str, argument=None, *, timeout: float = 10):
    address = target.get('webSocketDebuggerUrl')
    if not address:
        raise ValueError('missing page websocket')
    deadline = time.monotonic() + timeout
    ws = websocket.create_connection(address, timeout=timeout, suppress_origin=True)
    try:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError('page CDP deadline exceeded')
        ws.settimeout(remaining)
        ws.send(json.dumps({'id': 1, 'method': 'Runtime.evaluate', 'params': {
            'expression': '(%s)(%s)' % (expression, json.dumps(argument, ensure_ascii=False)),
            'awaitPromise': True, 'returnByValue': True,
        }}))
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError('page CDP deadline exceeded')
            ws.settimeout(remaining)
            response = json.loads(ws.recv())
            if response.get('id') != 1:
                continue
            result = response.get('result') or {}
            if response.get('error') or result.get('exceptionDetails'):
                raise RuntimeError('page CDP evaluation failed')
            return (result.get('result') or {}).get('value')
    finally:
        ws.close(timeout=1)
