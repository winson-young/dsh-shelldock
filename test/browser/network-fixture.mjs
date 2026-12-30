export const NETWORK_FRAME = [
  "__SHELLDOCK_NETWORK_BEGIN__",
  "ss",
  "tcp\tLISTEN\t10.20.30.40:22\t0.0.0.0:*\t111\tsshd\t001\t1001\t\t",
  "tcp\tESTAB\t10.20.30.40:22\t10.20.30.1:51234\t113\tsshd\t002\t1002\t1200\t2400",
  "tcp\tESTAB\t10.20.30.40:443\t10.20.30.9:60001\t222\tnginx\t003\t1003\t800\t400",
  "__SHELLDOCK_NETWORK_END__",
  "",
].join('\n')
