"""Enroll the one paired, wired iPhone in the local World Simulator receiver."""

import hashlib
import ipaddress
import json
import re
import secrets
import sys
import tempfile
from pathlib import Path

from phone import BUNDLE, ctl, select


def enroll(address, port, pin):
    host = ipaddress.IPv4Address(address)
    if not host.is_private or host.is_loopback or not (1024 <= port <= 65535) or not re.fullmatch('[0-9a-f]{64}', pin):
        raise ValueError('Cannot match current address.')
    device, _ = select()
    apps = ctl('device', 'info', 'apps', '--device', device, '--bundle-id', BUNDLE)['apps']
    if not any(app.get('bundleIdentifier') == BUNDLE for app in apps):
        raise ValueError('Please install“World Capture”.')
    # The Mac only persists a digest. The one-device capability goes directly
    # to the app's private Library over Apple's existing trusted USB connection.
    token = secrets.token_hex(32)
    record = dict(address=address, port=port, pin=pin, token=token)
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / 'WorldCapturePair.json'
        path.write_text(json.dumps(record))
        ctl('device', 'copy', 'to', '--device', device, '--domain-type', 'appDataContainer',
            '--domain-identifier', BUNDLE, '--source', str(path),
            '--destination', 'Library/' + path.name, timeout=18)
    return hashlib.sha256(token.encode()).hexdigest()


if __name__ == '__main__':
    try:
        print(enroll(sys.argv[1], int(sys.argv[2]), sys.argv[3]))
    except Exception:
        sys.exit('Please confirm iPhone Matched, unlocked and connected to this set Mac.')
