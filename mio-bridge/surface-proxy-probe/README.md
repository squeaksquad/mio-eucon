# EUCON Surface Proxy Probe

This probe tests the hardware-surface discovery path used by Avid's MC2ulator.
It publishes a Bonjour service:

```text
_EuConProxy._tcp
```

and listens for EuControl to connect.

Build:

```sh
cd ~/Downloads/mio-eucon/mio-bridge/surface-proxy-probe
chmod +x build.sh
./build.sh
```

Run:

```sh
./surface-proxy-probe 300
```

While it is running, check EuControl Settings > Surfaces. If EuControl connects,
the probe prints the accepted TCP connection and first bytes received.
