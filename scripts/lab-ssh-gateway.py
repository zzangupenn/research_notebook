#!/usr/bin/python3
"""OpenSSH ProxyUseFdpass helper. Select the first gateway delivering an SSH greeting."""
import array
import select
import socket
import subprocess
import sys
import time

HOSTS = {"cluster-a", "cluster-c", "cluster-d"}
GATEWAYS = ("gateway-a", "gateway-b")


def connect(host, gateway, timeout):
    local, remote = socket.socketpair()
    with remote:
        child = subprocess.Popen([
            "/usr/bin/ssh", "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
            "-oConnectTimeout=3", "-oConnectionAttempts=1", "-oForwardAgent=no",
            "-oServerAliveInterval=15", "-oServerAliveCountMax=3",
            "-W", host + ":22", gateway
        ], stdin=remote, stdout=remote, stderr=subprocess.DEVNULL)
    sent = False
    try:
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            if not select.select([local], [], [], max(0, end - time.monotonic()))[0]:
                break
            greeting = local.recv(4, socket.MSG_PEEK)
            if not greeting or not b'SSH-'.startswith(greeting):
                break
            if greeting == b'SSH-':
                # No client bytes are accepted or replayed before handing off the tunnel.
                with socket.socket(fileno=1) as client:
                    client.sendmsg([b'\0'], [(socket.SOL_SOCKET, socket.SCM_RIGHTS,
                                             array.array('i', [local.fileno()]))])
                sent = True
                return True
            time.sleep(.01)
        return False
    finally:
        local.close()
        if not sent:
            child.terminate()
            try:
                child.wait(timeout=.3)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()


if __name__ == '__main__':
    if len(sys.argv) != 3 or sys.argv[1] not in {h + '.example.invalid' for h in HOSTS} or sys.argv[2] != '22':
        sys.exit("Unsupported lab destination")
    for gateway in GATEWAYS:
        if connect(sys.argv[1], gateway, 2.8):
            sys.exit(0)
    sys.exit("Neither gateway-a nor gateway-b reached " + sys.argv[1])
