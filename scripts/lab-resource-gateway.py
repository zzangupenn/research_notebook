#!/usr/bin/python3
"""Forced SSH command. Only allowlisted read-only, pinned notebook probes are available."""
import os
from pathlib import Path
import sys

TARGETS = frozenset(('cluster-a', 'cluster-c', 'cluster-d'))
name = os.environ.get('SSH_ORIGINAL_COMMAND', '')
if name not in TARGETS:
    sys.exit('Unsupported resource target')
base = Path.home() / '.ssh'
os.execv('/usr/bin/ssh', ['ssh', '-4', '-T', '-n', '-F', '/dev/null',
        '-i', str(base / 'notebook_lab_probe'), '-oIdentitiesOnly=yes',
        '-oIdentityAgent=none', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes',
        '-oUserKnownHostsFile=' + str(base / 'notebook_lab_known_hosts'),
        '-oGlobalKnownHostsFile=/dev/null', '-oUpdateHostKeys=no', '-oConnectTimeout=4',
        '-oServerAliveInterval=5', '-oServerAliveCountMax=2',
        'monitor@' + name + '.example.invalid', 'resource-sample'])
