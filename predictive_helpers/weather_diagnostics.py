"""TEMPORARY (weather diagnosis): remove once the cause of the Open-Meteo stalls is known.

Scheduled weather runs on the collection server fail in stretches of hours: the TLS handshake
with api.open-meteo.com stalls until the timeout. After a request with no response,
events_weather.collect calls run(), and the runner records the result as one run-log message
("weather: diagnostics: ...", detail = the full results as JSON).

Checks, each time-limited and never raising:
  - dns:        what api.open-meteo.com resolves to (IPv4 / IPv6)
  - python:     TCP connect and TLS handshake to its IPv4 address, timed separately
  - curl:       curl -4 to the same API, with its own step timings
  - historical: the same TCP/TLS check against historical-forecast-api.open-meteo.com
  - env:        the task's user, Python, OpenSSL, certificate paths, proxy variable names
Makes no HTTP requests beyond curl's one GET; no API keys are involved.
"""

import json
import os
import socket
import ssl
import subprocess
import sys
import time

HOST = "api.open-meteo.com"
SECOND_HOST = "historical-forecast-api.open-meteo.com"
CURL_URL = f"https://{HOST}/v1/forecast?latitude=47.6&longitude=-122.3&current=temperature_2m"
TIMEOUT_S = 10
PROXY_NAMES = ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy")


def dns(host=HOST, resolve=socket.getaddrinfo):
    addresses = sorted({(family.name, info[0]) for family, _, _, _, info in resolve(host, 443, type=socket.SOCK_STREAM)})
    ipv4 = [a for f, a in addresses if f == "AF_INET"]
    ipv6 = [a for f, a in addresses if f == "AF_INET6"]
    return {"summary": f"dns {len(ipv4)} IPv4 {len(ipv6)} IPv6", "ipv4": ipv4, "ipv6": ipv6}


def tcp_tls(host=HOST, resolve=socket.getaddrinfo, connect=socket.create_connection, context=None, clock=time.monotonic):
    """TCP connect, then TLS handshake, to the host's first IPv4 address; times each step."""
    result = {"host": host}
    address = resolve(host, 443, family=socket.AF_INET, type=socket.SOCK_STREAM)[0][4][0]
    result["address"] = address
    started = clock()
    try:
        sock = connect((address, 443), timeout=TIMEOUT_S)
    except OSError as error:
        result["tcp"] = f"FAILED after {clock() - started:.2f} s ({type(error).__name__}: {error})"
        result["summary"] = f"{host} {address} tcp {result['tcp']}"
        return result
    result["tcp"] = f"{clock() - started:.2f} s"
    started = clock()
    try:
        sock.settimeout(TIMEOUT_S)
        with (context or ssl.create_default_context()).wrap_socket(sock, server_hostname=host) as tls:
            result["tls"] = f"{clock() - started:.2f} s"
            result["tls_version"] = tls.version()
    except OSError as error:
        result["tls"] = f"FAILED after {clock() - started:.2f} s ({type(error).__name__}: {error})"
    finally:
        sock.close()
    result["summary"] = f"{host} {address} tcp {result['tcp']} tls {result['tls']}"
    return result


def curl(run_command=subprocess.run):
    out = run_command(["curl", "-4", "-sS", "-o", "/dev/null", "--max-time", str(TIMEOUT_S), "-w",
                       "%{http_code} dns=%{time_namelookup} tcp=%{time_connect} tls=%{time_appconnect} total=%{time_total}",
                       CURL_URL], capture_output=True, text=True, timeout=TIMEOUT_S + 5)
    line = f"{out.stdout.strip()} exit={out.returncode}"
    if out.stderr.strip():
        line += f" ({out.stderr.strip()[:120]})"
    return {"summary": f"curl {line}"}


def env():
    try:
        import pwd
        user = pwd.getpwuid(os.getuid()).pw_name
    except Exception:  # not on every system
        user = None
    paths = ssl.get_default_verify_paths()
    return {"summary": f"uid {os.getuid()}", "user": user, "python": sys.executable, "python_version": sys.version.split()[0],
            "openssl": ssl.OPENSSL_VERSION, "cafile": paths.cafile, "capath": paths.capath,
            "openssl_cafile": paths.openssl_cafile, "openssl_capath": paths.openssl_capath,
            "proxy_variables_set": [name for name in PROXY_NAMES if os.environ.get(name)]}


CHECKS = [("dns", dns), ("python", tcp_tls), ("curl", curl), ("historical", lambda: tcp_tls(SECOND_HOST)), ("env", env)]


def run(checks=None):
    """Run every check. Returns (summary, detail): a one-line summary and the full results as JSON."""
    results, parts = {}, []
    for name, check in checks or CHECKS:
        try:
            results[name] = check()
        except Exception as error:  # a check must never stop collection
            results[name] = {"summary": f"{name} check failed ({type(error).__name__}: {error})"}
        parts.append(results[name]["summary"])
    return "diagnostics: " + "; ".join(parts), json.dumps(results, indent=1, default=str)
