# Agent Rooms 0.2.1

## Changes

- Replaces the VPN-only Hub deployment with a public HTTPS Hub protected by a
  configurable client-source IPv4/IPv6 CIDR allowlist.
- Adds direct TLS termination, TLS 1.2+ enforcement, startup checks for
  certificate SAN, validity dates and matching private key, and HSTS.
- Evaluates the TCP socket peer for the allowlist and ignores untrusted
  `X-Forwarded-For` headers. A reverse proxy is not part of the supported
  deployment.
- Replaces the Docker Hub deployment files with a plain Node.js 22+ Linux
  systemd deployment bundle and a Certbot renewal-hook example.
- Keeps HTTP for loopback-only local development; non-loopback/network Hub
  listeners require HTTPS. The app rejects CIDR combinations covering an
  entire IPv4 or IPv6 family.

## Verification

- Build and install-package checks passed.
- Source CIDR and HTTPS-origin checks passed, including IPv4, IPv6 and mapped
  IPv4 cases.
- Hub integration: 17/17 checks passed, including TLS handshake/HSTS, invalid
  certificate config rejection, source-IP rejection and spoofed-forwarding
  header handling.
- Remote integration: 7/7; plugin: 34/34; local service: 36/36; wake: 7/7;
  restart recovery: 1/1.

These tests ran on a development machine. Real Linux/systemd deployment,
certificate issuance/renewal, public cloud/host firewall behavior, fixed client
egress addresses and phone-browser use remain unverified. Do not treat this
release as production-ready until operations validates those conditions.

## Deployment

The Hub archive is a standalone Node.js/systemd package; **no Docker is used**.
Set `HUB_ALLOWED_CIDRS` to the phone and node public egress addresses (not the
Hub's own address), configure a matching valid HTTPS certificate, and apply the
same or narrower allowlist in the cloud security group and host firewall. See
the included `README.md` for setup and certificate-renewal notes.
