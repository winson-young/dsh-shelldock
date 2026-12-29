#!/usr/bin/env sh
# Stage 07.5 replay fixture only: disposable localhost OpenSSH with test account root/quality.
# Never expose this container beyond 127.0.0.1; it installs test packages on first start.
set -eu
name="${SD07_CONTAINER:-sd-07-5-tui}"
port="${SD07_PORT:-22222}"
docker rm -f "$name" >/dev/null 2>&1 || true
docker run -d --name "$name" -p "127.0.0.1:${port}:22" -e LANG=C.UTF-8 alpine:3.22 sh -c "
  set -eu
  apk add --no-cache openssh bash vim htop tmux procps coreutils >/dev/null 2>&1
  echo 'root:quality' | chpasswd
  ssh-keygen -A >/dev/null
  mkdir -p /run/sshd
  printf '%s\n' 'PermitRootLogin yes' 'PasswordAuthentication yes' 'AcceptEnv LANG LC_*' > /etc/ssh/sshd_config.d/quality.conf
  exec /usr/sbin/sshd -D -e
" >/dev/null
i=0
until docker exec "$name" sh -c "grep -q ' 00000000:0016 ' /proc/net/tcp" 2>/dev/null; do
  i=$((i + 1))
  if [ "$i" -ge 60 ]; then echo "stage07 fixture did not start sshd" >&2; exit 1; fi
  sleep 1
done
echo "stage07 quality SSH endpoint ready on 127.0.0.1:${port} (test account root/quality)"
