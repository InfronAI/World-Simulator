"""Read only WorldCapture's published scan index and the user-selected scan."""

import argparse
import json
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

BUNDLE = 'ai.worldsimulator.roomcapture'
ID = re.compile(r'[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}')


def ctl(*args, timeout=18):
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / 'output.json'
        proc = subprocess.run(
            ['xcrun', 'devicectl', *args, '--json-output', str(path), '--timeout', str(timeout)],
            capture_output=True,
            text=True,
            timeout=timeout + 5,
        )
        if proc.returncode:
            raise RuntimeError('Could not close temporary folder s iPhone, Trust this machine and turn it on“World Capture”.')
        return json.loads(path.read_text())['result']


def connected():
    if not shutil.which('xcrun'):
        return []
    result = []
    for d in ctl('list', 'devices')['devices']:
        props = d.get('properties', {})
        device = props.get('hardware', d.get('hardwareProperties', {}))
        conn = props.get('connection', d.get('connectionProperties', {}))
        if device.get('reality') != 'physical' or device.get('platform') != 'iOS':
            continue
        if conn.get('transportType') != 'wired' or conn.get('pairingState') != 'paired':
            continue
        if conn.get('state') == 'unavailable':
            continue
        result.append((device['udid'], device['marketingName']))
    return result


def select():
    targets = connected()
    if not targets:
        raise ValueError('Please pass USB Connect and unlock iPhone.')
    if len(targets) > 1:
        raise ValueError('Multiple devices detected. Please connect only to the one to be imported.')
    return targets[0]


def copy(udid, source, dest):
    # devicectl does not create the destination for an empty iOS directory.
    if source == 'Index' or source.startswith('Scans/'):
        dest.mkdir(parents=True, exist_ok=True)
    ctl(
        'device',
        'copy',
        'from',
        '--device',
        udid,
        '--domain-type',
        'appDataContainer',
        '--domain-identifier',
        BUNDLE,
        '--source',
        'Documents/' + source,
        '--destination',
        str(dest),
        timeout=150 if source.startswith('Scans/') else 12,
    )


def scan_summary(data):
    item = {k: data[k] for k in ('id', 'name', 'created', 'method', 'count', 'distance', 'hasFloor')}
    guide = data.get('guidance')
    if isinstance(guide, dict) and guide.get('frames') == item['count']:
        seen, multiple = guide.get('seen'), guide.get('multiple')
        if (type(seen) is int and type(multiple) is int and 0 <= seen < 4096
                and multiple >= 0 and multiple & seen == multiple):
            item['directions'] = seen.bit_count()
            item['multiViewDirections'] = multiple.bit_count()
            heights = guide.get('heights')
            if isinstance(heights, dict):
                lower, upper = heights.get('lower'), heights.get('upper')
                if all(type(value) is int and 0 <= value < 16 for value in (lower, upper)):
                    item['lowerSides'] = lower.bit_count()
                    item['upperSides'] = upper.bit_count()
    return item


def wifi_status(udid, root):
    """Small, non-identifying diagnostic for an already wired capture app."""
    target = root / 'wifi-state.json'
    try:
        copy(udid, target.name, target)
        if not target.is_file() or target.stat().st_size > 1024:
            return None
        item = json.loads(target.read_text())
        if item.get('state') not in (
            'disabled', 'background', 'connected', 'permission', 'noWifi', 'subnet', 'pairing',
            'unpaired', 'rejected', 'network', 'timeout', 'unreachable', 'certificate',
            'connecting', 'unavailable',
        ):
            return None
        return dict(state=item['state'], found=item.get('found') is True,
                    recording=item.get('recording') is True, updated=int(item.get('updated', 0)))
    except (OSError, KeyError, RuntimeError, TypeError, ValueError, AttributeError, subprocess.TimeoutExpired):
        return None


def status():
    result = dict(connected=False, installed=False, scans=[])
    try:
        udid, name = select()
        result.update(connected=True, model=name)
        apps = ctl('device', 'info', 'apps', '--device', udid, '--bundle-id', BUNDLE)['apps']
        if not any(app.get('bundleIdentifier') == BUNDLE for app in apps):
            return {**result, 'message': 'Not installed“World Capture”.You can first import the video taken by the camera.'}
        result['installed'] = True
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            copy(udid, 'capabilities.json', root / 'capabilities.json')
            capabilities = json.loads((root / 'capabilities.json').read_text())
            result.update(
                lidar=bool(capabilities['sceneDepth']),
                tracking=bool(capabilities['worldTracking']),
                version=str(capabilities.get('version', '')),
                guide=capabilities.get('captureGuide') is True,
            )
            if capabilities.get('wifiLink') is True:
                result['wifi'] = wifi_status(udid, root)
            copy(udid, 'Index', root / 'Index')
            for file in (root / 'Index').rglob('*.json'):
                if not ID.fullmatch(file.stem) or file.stat().st_size > 65536:
                    continue
                data = json.loads(file.read_text())
                if data['id'] == file.stem:
                    result['scans'].append(scan_summary(data))
            result['scans'].sort(key=lambda x: x['created'], reverse=True)
            if result['scans']:
                result['message'] = 'Connected“World Capture”'
            elif result['guide']:
                result['message'] = 'in“World Capture”Start scanning. You can check the records here after the shooting is done.'
            else:
                result['message'] = 'Please do a scan on your cell phone and refresh the list.'
    except (ValueError, RuntimeError) as e:
        result.update(message=str(e))
    except (OSError, KeyError, subprocess.TimeoutExpired):
        result.update(message='Scan index not read. Please confirm Xcode Available. Unlock iPhone And open it once“World Capture”.')
    return result


def pull(scan_id, target):
    if not ID.fullmatch(scan_id):
        raise ValueError('Invalid scan number.')
    udid, _ = select()
    copy(udid, 'Scans/' + scan_id, target)
    manifest = next(iter(target.rglob('scan.json')), None)
    if not manifest or json.loads(manifest.read_text()).get('id') != scan_id:
        raise ValueError('Scan record is incomplete. Unlock the device and try again.')
    return manifest.parent


if __name__ == '__main__':
    cli = argparse.ArgumentParser()
    cli.add_argument('--select', action='store_true')
    args = cli.parse_args()
    if args.select:
        try:
            print(select()[0])
        except (OSError, KeyError, ValueError, RuntimeError, subprocess.TimeoutExpired) as error:
            print(
                str(error)
                if isinstance(error, (ValueError, RuntimeError))
                else 'Unable to query iPhone, Please check Xcode and USB Connect.',
                file=sys.stderr,
            )
            sys.exit(1)
    else:
        print(json.dumps(status(), ensure_ascii=False))
