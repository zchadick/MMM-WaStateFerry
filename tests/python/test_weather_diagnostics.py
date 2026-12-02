"""TEMPORARY (weather diagnosis): tests for predictive_helpers/weather_diagnostics.py; remove with it.
No network: stand-in resolver, sockets and curl.

Run from the module directory:  python3 -m unittest discover -s tests/python
"""

import json
import os
import socket
import subprocess
import sys
import unittest
from unittest import mock

HELPERS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "predictive_helpers")
sys.path.insert(0, HELPERS)

import weather_diagnostics as diag  # noqa: E402


def resolve(host, port, family=0, type=0):
    answers = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("51.81.167.44", 443)),
               (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("2001:db8::1", 443, 0, 0))]
    return [a for a in answers if not family or a[0] == family]


class Clock:
    def __init__(self, *times):
        self.times = list(times)

    def __call__(self):
        return self.times.pop(0)


class Sock:
    closed = False

    def settimeout(self, seconds):
        self.timeout = seconds

    def close(self):
        self.closed = True


class Context:
    def __init__(self, error=None):
        self.error = error

    def wrap_socket(self, sock, server_hostname):
        if self.error:
            raise self.error
        context = self

        class Tls:
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

            def version(self):
                return "TLSv1.3"
        context.hostname = server_hostname
        return Tls()


class ChecksTest(unittest.TestCase):
    def test_dns_counts_ipv4_and_ipv6_addresses(self):
        result = diag.dns(resolve=resolve)
        self.assertEqual(result["summary"], "dns 1 IPv4 1 IPv6")
        self.assertEqual(result["ipv4"], ["51.81.167.44"])

    def test_tcp_and_tls_are_timed_separately(self):
        sock, context = Sock(), Context()
        result = diag.tcp_tls(resolve=resolve, connect=lambda address, timeout: sock, context=context,
                              clock=Clock(0.0, 0.02, 0.02, 0.07))
        self.assertEqual(result["summary"], "api.open-meteo.com 51.81.167.44 tcp 0.02 s tls 0.05 s")
        self.assertEqual((result["tls_version"], context.hostname, sock.timeout, sock.closed),
                         ("TLSv1.3", "api.open-meteo.com", 10, True))

    def test_a_stalled_handshake_is_reported_with_its_time(self):
        sock = Sock()
        result = diag.tcp_tls(resolve=resolve, connect=lambda address, timeout: sock,
                              context=Context(socket.timeout("_ssl.c:1130: The handshake operation timed out")),
                              clock=Clock(0.0, 0.02, 0.02, 10.02))
        self.assertIn("tcp 0.02 s tls FAILED after 10.00 s (", result["summary"])
        self.assertIn("handshake operation timed out", result["summary"])
        self.assertTrue(sock.closed)

    def test_a_failed_connect_is_reported(self):
        def connect(address, timeout):
            raise ConnectionRefusedError("refused")
        result = diag.tcp_tls(resolve=resolve, connect=connect, clock=Clock(0.0, 1.5))
        self.assertEqual(result["summary"], "api.open-meteo.com 51.81.167.44 tcp FAILED after 1.50 s (ConnectionRefusedError: refused)")

    def test_curl_uses_ipv4_a_time_limit_and_reports_its_step_timings(self):
        seen = []

        def run_command(args, **kwargs):
            seen.append((args, kwargs))
            return subprocess.CompletedProcess(args, 28, "000 dns=0.001 tcp=0.02 tls=0 total=10.0", "curl: (28) timed out")
        result = diag.curl(run_command=run_command)
        self.assertEqual(result["summary"], "curl 000 dns=0.001 tcp=0.02 tls=0 total=10.0 exit=28 (curl: (28) timed out)")
        args, kwargs = seen[0]
        self.assertEqual(args[:2], ["curl", "-4"])
        self.assertEqual(args[args.index("--max-time") + 1], "10")
        self.assertEqual(kwargs["timeout"], 15)

    def test_env_lists_proxy_variable_names_never_values(self):
        with mock.patch.dict(os.environ, {"HTTPS_PROXY": "http://user:secret@proxy:8080"}):
            result = diag.env()
        self.assertIn("HTTPS_PROXY", result["proxy_variables_set"])
        self.assertNotIn("secret", json.dumps(result))
        self.assertIn("openssl", result)


class RunTest(unittest.TestCase):
    def test_a_summary_line_and_full_json_detail(self):
        summary, detail = diag.run([("a", lambda: {"summary": "a ok", "x": 1}), ("b", lambda: {"summary": "b ok"})])
        self.assertEqual(summary, "diagnostics: a ok; b ok")
        self.assertEqual(json.loads(detail)["a"]["x"], 1)

    def test_a_check_that_raises_is_reported_and_the_rest_still_run(self):
        def broken():
            raise FileNotFoundError("curl")
        summary, _ = diag.run([("curl", broken), ("env", lambda: {"summary": "uid 1"})])
        self.assertEqual(summary, "diagnostics: curl check failed (FileNotFoundError: curl); uid 1")


if __name__ == "__main__":
    unittest.main()
