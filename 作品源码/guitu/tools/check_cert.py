"""Check a TLS certificate using only the Python standard library."""
import argparse
import datetime
import json
import socket
import ssl
import sys

BEIJING = datetime.timezone(datetime.timedelta(hours=8))


def check(host, port, timeout=8):
    context = ssl.create_default_context()
    with socket.create_connection((host, port), timeout=timeout) as raw:
        with context.wrap_socket(raw, server_hostname=host) as tls:
            cert = tls.getpeercert()
    before = datetime.datetime.strptime(cert["notBefore"], "%b %d %H:%M:%S %Y %Z").replace(
        tzinfo=datetime.timezone.utc).astimezone(BEIJING)
    after = datetime.datetime.strptime(cert["notAfter"], "%b %d %H:%M:%S %Y %Z").replace(
        tzinfo=datetime.timezone.utc).astimezone(BEIJING)
    remaining = (after - datetime.datetime.now(datetime.timezone.utc).astimezone(BEIJING)).total_seconds() / 3600
    issuer = ", ".join("=".join(part) for rdn in cert.get("issuer", ()) for part in rdn)
    return {"host": host, "port": port, "issuer": issuer, "notBefore": before.isoformat(),
            "notAfter": after.isoformat(), "remainingHours": round(remaining, 2), "valid": remaining >= 0}


def main(argv=None):
    parser = argparse.ArgumentParser(description="检查 TLS 证书有效期")
    parser.add_argument("host", nargs="?", default="47.110.60.37")
    parser.add_argument("port", nargs="?", type=int, default=8443)
    parser.add_argument("--json", action="store_true", dest="as_json")
    args = parser.parse_args(argv)
    try:
        result = check(args.host, args.port)
    except (OSError, ssl.SSLError, KeyError, ValueError) as exc:
        result = {"host": args.host, "port": args.port, "error": str(exc)}
        print(json.dumps(result, ensure_ascii=False) if args.as_json else "证书检查失败：" + str(exc))
        return 2
    print(json.dumps(result, ensure_ascii=False) if args.as_json else "\n".join((
        "签发者：" + result["issuer"], "北京时间 notBefore：" + result["notBefore"],
        "北京时间 notAfter：" + result["notAfter"], "剩余小时数：%.2f" % result["remainingHours"])))
    if not result["valid"]:
        return 2
    return 0 if result["remainingHours"] >= 48 else 1


if __name__ == "__main__":
    sys.exit(main())
