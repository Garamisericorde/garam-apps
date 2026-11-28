# Own VPN server

Create a dedicated Ubuntu VPS before running setup-wireguard.sh. No cloud
account or resource is created by this script. Oracle Always Free is one
possible host, subject to account verification, capacity, quotas and reclamation.
Only use resources explicitly marked Always Free eligible; trial credits alone
do not make a VM permanently free. Keep the account on the free tier.

Suggested initial size: one small Always Free Ubuntu VM with a public IPv4
address and a 50 GB boot volume, within the account's remaining free quota.
Frankfurt is a candidate region for Turkey; latency must be measured and free
capacity is not guaranteed. Home-region selection constrains free instances.

Before deploying, restrict SSH ingress to the administrator's public IP. Allow
UDP 443 ingress for the VPN; keep outbound Internet access enabled. Both cloud
security rules and the Ubuntu host firewall must permit the tunnel.

Upload the script with SCP, then run:

```
sudo bash setup-wireguard.sh SERVER_PUBLIC_IPV4
```

The script refuses to overwrite existing G-DPI keys. It generates a server and
one private client configuration, configures IPv4 forwarding and NAT, and starts
the service. It is intended for a dedicated VM; it changes forwarding/firewall
settings and installs Ubuntu packages. Transfer /root/g-dpi-client.conf securely
to the Windows client. Never place it in Git, a release ZIP or a shared message.
Each additional user needs a separate key and tunnel address.

The initial profile routes all traffic through the VPN. IPv6 Internet egress
is not configured and the client sends IPv6 into the tunnel to avoid a direct
IPv6 bypass. WireGuard needs UDP reachability; UDP 443 is not an HTTPS camouflage
protocol and does not guarantee bypass on Vodafone. No live server or end-to-end
connection has been provisioned yet.

Oracle free-tier information:
https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm
