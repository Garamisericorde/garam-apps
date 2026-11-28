#!/usr/bin/env bash
set -euo pipefail

# Run on a dedicated Ubuntu VPS, not on the Windows client.
if [[ "$EUID" != 0 ]]; then echo 'Run this script with sudo.' >&2; exit 1; fi
if [[ $# != 1 ]]; then echo 'Usage: sudo bash setup-wireguard.sh PUBLIC_IPV4' >&2; exit 1; fi
endpoint="$1"
if [[ ! "$endpoint" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then echo 'A public IPv4 address is required.' >&2; exit 1; fi
IFS='.' read -r -a octets <<< "$endpoint"
for octet in "${octets[@]}"; do if (( 10#$octet > 255 )); then echo 'Invalid IPv4 address.' >&2; exit 1; fi; done
if [[ -e /etc/wireguard/g-dpi.conf || -e /root/g-dpi-client.conf ]]; then
  echo 'Existing G-DPI configuration found; refusing to overwrite keys.' >&2; exit 1
fi
source /etc/os-release
if [[ "${ID:-}" != ubuntu ]]; then echo 'This installer supports Ubuntu only.' >&2; exit 1; fi
wan="$(ip -4 route get 1.1.1.1 | awk '{for (i=1;i<=NF;i++) if ($i=="dev") {print $(i+1);exit}}')"
if [[ ! "$wan" =~ ^[a-zA-Z0-9_.:-]+$ ]]; then echo 'Cannot identify the outbound interface.' >&2; exit 1; fi
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y wireguard iptables
install -d -m 700 /etc/wireguard
umask 077
server_key="$(wg genkey)"
client_key="$(wg genkey)"
server_public="$(printf '%s' "$server_key" | wg pubkey)"
client_public="$(printf '%s' "$client_key" | wg pubkey)"
cat > /etc/wireguard/g-dpi.conf <<EOF
[Interface]
Address = 10.77.0.1/24
ListenPort = 443
PrivateKey = $server_key
PostUp = iptables -I INPUT 1 -p udp --dport 443 -j ACCEPT; iptables -I FORWARD 1 -i %i -o $wan -j ACCEPT; iptables -I FORWARD 1 -i $wan -o %i -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT; iptables -t nat -A POSTROUTING -s 10.77.0.0/24 -o $wan -j MASQUERADE
PostDown = iptables -D INPUT -p udp --dport 443 -j ACCEPT; iptables -D FORWARD -i %i -o $wan -j ACCEPT; iptables -D FORWARD -i $wan -o %i -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT; iptables -t nat -D POSTROUTING -s 10.77.0.0/24 -o $wan -j MASQUERADE

[Peer]
PublicKey = $client_public
AllowedIPs = 10.77.0.2/32
EOF
cat > /root/g-dpi-client.conf <<EOF
[Interface]
PrivateKey = $client_key
Address = 10.77.0.2/32
DNS = 9.9.9.9
MTU = 1380

[Peer]
PublicKey = $server_public
AllowedIPs = 0.0.0.0/0, ::/0
Endpoint = $endpoint:443
PersistentKeepalive = 25
EOF
printf 'net.ipv4.ip_forward=1\n' > /etc/sysctl.d/90-g-dpi-forward.conf
sysctl -p /etc/sysctl.d/90-g-dpi-forward.conf
systemctl enable --now wg-quick@g-dpi
echo 'Server started on UDP 443. Also allow UDP 443 in the cloud security list / NSG.'
echo 'Private client configuration: /root/g-dpi-client.conf. Transfer it securely; never publish it.'
echo 'This configuration tunnels IPv4 Internet traffic and blocks IPv6 Internet traffic through an unsupported route.'
