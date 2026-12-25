#!/usr/bin/python3
"""Fixed, read-only Linux probe used by restricted SSH monitoring keys."""
import csv
from contextlib import contextmanager
import datetime
import fcntl
import io
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import threading
import time

WINDOW_SECONDS = 2
SAMPLE_COUNT = 10
SAMPLE_INTERVAL_SECONDS = WINDOW_SECONDS / SAMPLE_COUNT
THERMAL_SAMPLE_COUNT = 1
THERMAL_QUERY_TIMEOUT_SECONDS = 2


@contextmanager
def probe_lock(lock_path=None, timeout=8):
    # Both notebook collectors log in as the same monitoring user on a target.
    # Serialize their complete windows: separate nvidia-smi processes can block
    # each other inside NVML even when Python workers run independently.
    path = Path(lock_path) if lock_path is not None else Path.home() / '.local/state/research-notebook-monitor/probe.lock'
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    descriptor = os.open(str(path), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():
            raise OSError('Invalid probe lock')
        os.fchmod(descriptor, 0o600)
        deadline = time.monotonic() + timeout
        while True:
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError('Another resource check is still running')
                time.sleep(min(0.05, remaining))
        yield
    finally:
        # Closing also releases the lock after errors or process termination.
        os.close(descriptor)


def serialized_sample(lock_path=None, timeout=8):
    with probe_lock(lock_path, timeout):
        return sample()


def stamp():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def cpu_ticks(text):
    values = [int(item) for item in text.splitlines()[0].split()[1:9]]
    if len(values) != 8:
        raise ValueError('CPU counters unavailable')
    return sum(values), values[3] + values[4]


def cpu_percent(before, after):
    total, idle = after[0] - before[0], after[1] - before[1]
    if total <= 0 or idle < 0:
        raise ValueError('CPU counters unavailable')
    return max(0.0, min(100.0, 100.0 * (total - idle) / total))


def memory(text):
    values = {line.split(':')[0]: int(line.split()[1]) * 1024 for line in text.splitlines() if line.startswith(('MemTotal:', 'MemAvailable:'))}
    total, available = values['MemTotal'], values['MemAvailable']
    if not 0 <= available <= total:
        raise ValueError('Memory counters unavailable')
    return total, total - available, available


def local_mounts(text):
    """Select local storage once per filesystem, excluding virtual/network mounts."""
    local_types = {'ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'zfs', 'f2fs', 'jfs',
                   'reiserfs', 'bcachefs', 'vfat', 'exfat', 'ntfs', 'ntfs3',
                   'fuseblk', 'fuse.ntfs-3g', 'fuse.exfat', 'udf', 'iso9660'}
    candidates = []
    for line in text.splitlines():
        fields = line.split()
        try:
            separator = fields.index('-')
            kind, source = fields[separator + 1:separator + 3]
            mountpoint = re.sub(r'\\([0-7]{3})', lambda match: chr(int(match.group(1), 8)), fields[4])
            if kind not in local_types or source.startswith('/dev/loop') or not mountpoint.startswith('/') or any(ord(char) < 32 for char in mountpoint):
                continue
            candidates.append((fields[2], mountpoint, kind))
        except (ValueError, IndexError):
            continue
    seen, mounts = set(), []
    for device, mountpoint, kind in sorted(candidates, key=lambda item: (len(item[1]), item[1])):
        if device in seen:
            continue
        seen.add(device)
        mounts.append((mountpoint, kind))
    return mounts


def disk_space():
    try:
        mounts = local_mounts(Path('/proc/self/mountinfo').read_text())
    except OSError:
        return {'status': 'unavailable', 'error': 'Disk readings unavailable.', 'filesystems': []}
    volumes, failed = [], len(mounts) > 64
    for mountpoint, kind in mounts[:64]:
        try:
            info = os.statvfs(mountpoint)
            block = info.f_frsize or info.f_bsize
            total, free = info.f_blocks * block, info.f_bfree * block
            available = max(0, info.f_bavail) * block
            if not 0 <= available <= free <= total or total <= 0:
                raise ValueError('Invalid disk counters')
            volumes.append({'mountpoint': mountpoint, 'filesystem': kind, 'totalBytes': total,
                            'usedBytes': total - free, 'availableBytes': available})
        except (OSError, ValueError):
            failed = True
    complete = bool(volumes) and not failed
    return {'status': 'ok' if complete else 'partial' if volumes else 'unavailable',
            'error': '' if complete else 'Some disk readings unavailable.' if volumes else 'Disk readings unavailable.',
            'filesystems': volumes}


def cpu_thermal_snapshot(blocks, root=Path('/sys/devices/system/cpu')):
    groups = {'core': {}, 'package': {}}
    for block in blocks:
        processor = block.get('processor', '')
        if not processor.isdigit():
            continue
        package = block.get('physical id', '0')
        core = (package, block.get('core id', processor))
        groups['core'].setdefault(core, []).append(processor)
        groups['package'].setdefault(package, []).append(processor)
    def counter(file):
        try:
            value = int(file.read_text().strip())
            return value if 0 <= value < 2 ** 64 else None
        except (OSError, ValueError):
            return None
    return {kind: {key: {cpu: {'count': counter(root / ('cpu' + cpu) / 'thermal_throttle' / (kind + '_throttle_count')),
                              'time': counter(root / ('cpu' + cpu) / 'thermal_throttle' / (kind + '_throttle_total_time_ms'))}
                          for cpu in cpus} for key, cpus in groups[kind].items()} for kind in groups}


def cpu_thermal_delta(before, after):
    value = {}
    complete, observed = True, False
    for kind, plural in [('core', 'cores'), ('package', 'packages')]:
        initial, final = before.get(kind, {}), after.get(kind, {})
        counts, times, checked = [], [], 0
        for key, members in initial.items():
            last_members = final.get(key, {})
            increments, durations = [], []
            for cpu, first in members.items():
                last = last_members.get(cpu, {})
                a, b = first.get('count'), last.get('count')
                if a is None or b is None or b < a:
                    continue
                increments.append(b - a)
                a, b = first.get('time'), last.get('time')
                if a is not None and b is not None and b >= a:
                    durations.append(b - a)
            checked += int(bool(members) and len(increments) == len(members) and set(members) == set(last_members))
            # Inspect every logical CPU, but do not multiply an event broadcast
            # across SMT siblings or every CPU in a physical package.
            if increments:
                counts.append(max(increments))
            if durations:
                times.append(max(durations))
        def total(items):
            return sum(items) if items and sum(items) <= 2 ** 53 - 1 else None
        events, duration = total(counts), total(times)
        value[kind + 'Events'], value[kind + 'TimeMs'] = events, duration
        value[plural + 'Checked'], value[plural + 'Expected'] = checked, len(initial)
        complete = complete and bool(initial) and checked == len(initial) and set(initial) == set(final) and events is not None
        observed = observed or (events or 0) > 0 or (duration or 0) > 0
    value['status'] = 'observed' if observed else 'no_events' if complete else 'unavailable'
    return value


def gpu_rows(text):
    rows = []
    def value(item):
        try:
            result = float(item)
            return result if result >= 0 and result < float('inf') else None
        except ValueError:
            return None
    for row in csv.reader(io.StringIO(text)):
        if len(row) not in (7, 10):
            raise ValueError('Invalid GPU response')
        index, uuid, name, util, used, total, _driver = [item.strip() for item in row[:7]]
        flags = {'temperature': None, 'software': None, 'hardware': None}
        if len(row) == 10:
            def active(item):
                return {'active': True, 'not active': False, '1': True, '0': False}.get(item.strip().lower())
            flags = {'temperature': value(row[7]), 'software': active(row[8]), 'hardware': active(row[9])}
        rows.append({'index': int(index), 'uuid': uuid, 'name': name, 'utilizationPercent': value(util), 'memoryUsedBytes': None if value(used) is None else value(used) * 2 ** 20, 'memoryTotalBytes': None if value(total) is None else value(total) * 2 ** 20, '_thermal': flags})
    return rows


def gpu_thermal(rows, expected_count=THERMAL_SAMPLE_COUNT):
    checked, active, reasons, temperatures = 0, 0, set(), []
    for row in rows:
        flags = row['_thermal']
        if flags['temperature'] is not None and flags['temperature'] <= 200:
            temperatures.append(flags['temperature'])
        triggered = flags['software'] is True or flags['hardware'] is True
        known = triggered or (flags['software'] is False and flags['hardware'] is False)
        checked += int(known)
        active += int(triggered)
        for reason in ['software', 'hardware']:
            if flags[reason] is True:
                reasons.add(reason)
    return {'status': 'active' if active else 'clear' if checked == expected_count else 'unavailable',
            'expectedSampleCount': expected_count, 'sampleCount': checked, 'activeSamples': active, 'reasons': sorted(reasons),
            'temperatureC': max(temperatures) if temperatures else None}


def sample():
    info = Path('/proc/cpuinfo').read_text()
    blocks = [dict(line.split(':', 1) for line in block.splitlines() if ':' in line) for block in info.split('\n\n') if block.strip()]
    blocks = [{key.strip(): value.strip() for key, value in block.items()} for block in blocks]
    cores = {(block.get('physical id', '0'), block.get('core id', block.get('processor', '0'))) for block in blocks}
    threads = len(os.sched_getaffinity(0))
    # /proc/stat is machine-wide, so report all logical CPUs rather than affinity.
    threads = sum(line.startswith('cpu') and len(line.split()[0]) > 3 for line in Path('/proc/stat').read_text().splitlines()) or threads
    model = next((block.get('model name') for block in blocks if block.get('model name')), 'CPU')[:160]
    user_smi = Path.home() / '.local/bin/nvidia-smi'
    smi = str(user_smi) if user_smi.is_file() else shutil.which('nvidia-smi')
    thermal_before = cpu_thermal_snapshot(blocks)
    started_at, start = stamp(), time.monotonic()
    before = cpu_ticks(Path('/proc/stat').read_text())
    memory_samples, gpu_samples, thermal_samples, errors = [], {}, {}, []
    def collect_gpu():
        if not smi:
            errors.append('NVIDIA monitoring tool unavailable.')
            return
        # Begin GPU reads at 0, .2, ... 1.8 seconds so command latency stays
        # inside the measurement window rather than extending its last sample.
        query = 'index,uuid,name,utilization.gpu,memory.used,memory.total,driver_version'
        for index in range(SAMPLE_COUNT):
            time.sleep(max(0, start + index * SAMPLE_INTERVAL_SECONDS - time.monotonic()))
            remaining = start + WINDOW_SECONDS - time.monotonic()
            if remaining <= 0:
                return
            try:
                def read(fields):
                    timeout = start + WINDOW_SECONDS - time.monotonic()
                    if timeout <= 0:
                        raise subprocess.TimeoutExpired(smi, 0)
                    return subprocess.run([smi, '--query-gpu=' + fields, '--format=csv,noheader,nounits'], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=timeout)
                result = read(query)
                if result.returncode:
                    errors.append('NVIDIA driver/library mismatch.' if 'mismatch' in result.stderr.lower() or 'mismatch' in result.stdout.lower() else 'GPU readings unavailable.')
                    return
                for row in gpu_rows(result.stdout):
                    gpu_samples.setdefault(row['uuid'], []).append(row)
            except subprocess.TimeoutExpired:
                errors.append('GPU sampling timed out.')
                return
            except (OSError, ValueError):
                errors.append('GPU readings unavailable.')
                return
    def collect_gpu_thermal():
        if not smi:
            return
        # Read one thermal-status snapshot after the utilization window.
        # Older drivers can serialize NVML calls across both processes and
        # threads; no thermal query may compete with utilization sampling.
        query = 'index,uuid,name,utilization.gpu,memory.used,memory.total,driver_version,temperature.gpu,clocks_event_reasons.sw_thermal_slowdown,clocks_event_reasons.hw_thermal_slowdown'
        for index in range(THERMAL_SAMPLE_COUNT):
            try:
                result = subprocess.run([smi, '--query-gpu=' + query, '--format=csv,noheader,nounits'], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=THERMAL_QUERY_TIMEOUT_SECONDS)
                if result.returncode:
                    return
                for row in gpu_rows(result.stdout):
                    thermal_samples.setdefault(row['uuid'], []).append(row)
            except (OSError, ValueError, subprocess.TimeoutExpired):
                return
    worker = threading.Thread(target=collect_gpu, daemon=True)
    worker.start()
    for index in range(1, SAMPLE_COUNT + 1):
        time.sleep(max(0, start + index * SAMPLE_INTERVAL_SECONDS - time.monotonic()))
        after = cpu_ticks(Path('/proc/stat').read_text())
        duration = time.monotonic() - start
        memory_samples.append(memory(Path('/proc/meminfo').read_text()))
    worker.join(timeout=2.5)
    if worker.is_alive():
        raise RuntimeError('GPU probe did not finish')
    thermal_after = cpu_thermal_snapshot(blocks)
    collect_gpu_thermal()
    devices = []
    for rows in gpu_samples.values():
        last = rows[-1]
        if last['memoryTotalBytes'] is None:
            errors.append('GPU memory unavailable.')
            continue
        def average(key):
            values = [row[key] for row in rows if row[key] is not None]
            return round(sum(values) / len(values), 3) if values else None
        device = {key: value for key, value in last.items() if key != '_thermal'}
        devices.append({**device, 'sampleCount': len(rows), 'utilizationPercent': average('utilizationPercent'), 'memoryUsedBytes': average('memoryUsedBytes'), 'thermal': gpu_thermal(thermal_samples.get(last['uuid'], []))})
    complete = bool(devices) and not errors and all(device['sampleCount'] == SAMPLE_COUNT and device['utilizationPercent'] is not None and device['memoryUsedBytes'] is not None for device in devices)
    gpu_error = '' if complete else (errors[0] if errors else 'Some GPU readings unavailable.')
    if devices and min(device['sampleCount'] for device in devices) < SAMPLE_COUNT and gpu_error in ['GPU sampling timed out.', 'Some GPU readings unavailable.']:
        gpu_error = 'Incomplete GPU sampling (%s/%s readings).' % (min(device['sampleCount'] for device in devices), SAMPLE_COUNT)
    return {'startedAt': started_at, 'windowSeconds': WINDOW_SECONDS, 'sampleIntervalSeconds': SAMPLE_INTERVAL_SECONDS,
            'durationSeconds': round(duration, 3), 'sampleCount': SAMPLE_COUNT,
            'cpu': {'model': model, 'threads': threads, 'cores': min(len(cores) or threads, threads), 'usagePercent': round(cpu_percent(before, after), 3), 'thermal': cpu_thermal_delta(thermal_before, thermal_after)},
            'ram': dict(zip(['totalBytes', 'usedBytes', 'availableBytes'], [round(sum(row[i] for row in memory_samples) / SAMPLE_COUNT) for i in range(3)])),
            'disk': disk_space(),
            'gpu': {'status': 'ok' if complete else 'partial' if devices else 'unavailable', 'error': gpu_error, 'devices': sorted(devices, key=lambda device: device['index'])}}


if __name__ == '__main__':
    try:
        print(json.dumps(serialized_sample(), allow_nan=False, separators=(',', ':')))
    except Exception:
        print(json.dumps({'error': 'Resource counters unavailable.'}))
        raise SystemExit(1)
