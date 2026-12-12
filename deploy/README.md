# Agent Rooms Hub — Linux/systemd deployment

This bundle runs the Hub directly with Node.js 22 or newer. **It does not use
Docker or a reverse proxy.** The Hub terminates TLS on the server and checks
each request's actual TCP peer against `HUB_ALLOWED_CIDRS`; it ignores
`X-Forwarded-For`.

## Files

- `hub/main.js` and `hub/public/`: Hub server and web console.
- `deploy/agent-rooms-hub.service`: hardened systemd unit for an `agent-rooms` user.
- `deploy/hub.env.example`: configuration template. Replace all documentation-only
  values before starting the service.
- `deploy/install-certbot-deploy-hook.sh`: optional Certbot hook for copying renewed
  cert/key files and restarting this Hub only for its configured certificate.

## Required setup

1. Install Node.js 22+ and create an `agent-rooms` system account and persistent
   writable directory `/var/lib/agent-rooms/hub`.
2. Install `hub/main.js` at `/opt/agent-rooms/hub/main.js`, `hub/public/` at
   `/opt/agent-rooms/hub/public/`, and the service unit at
   `/etc/systemd/system/agent-rooms-hub.service`. The service runs as the
   `agent-rooms` user and listens on TCP 443.
3. Copy `deploy/hub.env.example` to `/etc/agent-rooms/hub.env`, set mode `0640` and
   owner `root:agent-rooms`. Set `HUB_ORIGIN` to the public HTTPS origin and
   `HUB_ALLOWED_CIDRS` to the **phone and node public egress IPs/CIDRs** (not
   the Hub server's IP). Generate `HUB_ADMIN_TOKEN` with
   `openssl rand -hex 32`; never commit the actual value.
4. Install a valid TLS fullchain and matching private key at the paths in the
   environment file. The service account must be able to read them. The Hub
   validates the SAN, validity dates and key pair at startup, and refuses
   public HTTP. For a bare public IP, see the root `README.md` for Certbot instructions
   and account for the IP certificate's 160-hour lifetime and renewal hook.
5. Configure both the cloud security group and host firewall to allow TCP 443
   only from the same or a narrower client-source allowlist. If issuing via
   Certbot standalone HTTP-01, TCP 80 must also be reachable during validation;
   keep it closed otherwise. Do not use `0.0.0.0/0` and do not put an
   unconfigured proxy/CDN in front of the Hub.
6. Run `systemctl daemon-reload` and `systemctl enable --now agent-rooms-hub`.
   Confirm `systemctl status agent-rooms-hub`, open `HUB_ORIGIN` from an allowed
   source IP, and use the admin token to sign in.

The allowlist restricts inbound clients; it is separate from the server's own
public IP. If a phone or node's egress IP changes, update both the application
and firewall rules. Carrier/mobile egress addresses may not be stable.

Do not place real room data on the Hub until operations has separately tested
the actual systemd host, certificate issuance and renewal, firewall behavior,
backup/restore and phone browser experience. Automated tests on a development
machine are not production deployment evidence.
