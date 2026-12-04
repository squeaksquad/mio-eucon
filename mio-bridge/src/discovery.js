'use strict';
const { exec } = require('child_process');

// Find ALL TCP ports used by MC_Client, MIOConsole3d (MIOConsol), and EuControl
// on 127.0.0.1, so the tap can capture data from every connection in the EUCON
// protocol — not just the initial handshake but also state/registration traffic.
//
// The EUCON protocol uses multiple parallel TCP connections:
//   MC_Client   (LISTEN) ↔ EuControl
//   MC_Client           ↔ EuControl (LISTEN)
//   MIOConsol   (LISTEN) ↔ EuControl
//   MIOConsol           ↔ EuControl (LISTEN)
//
// Returns: Promise<{ serverPort, serverPorts, euControlPort }>
//   serverPorts:   All ports used by MC_Client, MIOConsol, or EuControl.
//   serverPort:    First MC_Client listen port (for legacy compat / logging).
//   euControlPort: null (we tap all connections; not needed for filter).
function discoverPorts() {
  return new Promise((resolve, reject) => {
    exec('/usr/sbin/lsof -i TCP -n -P', (err, stdout) => {
      if (err) return reject(new Error(`lsof failed: ${err.message}`));

      const lines = stdout.split('\n');
      const portSet        = new Set();
      const mcListenPorts  = [];
      let   foundMcClient  = false;

      for (const line of lines) {
        if (!line.includes('127.0.0.1')) continue;

        const isMcClient  = /MC_Client/i.test(line);
        const isMioConsol = /MIOConsol/i.test(line);
        const isEuControl = /EuControl/i.test(line);

        if (!isMcClient && !isMioConsol && !isEuControl) continue;

        // Record every 127.0.0.1:PORT that appears on this line
        const matches = [...line.matchAll(/127\.0\.0\.1:(\d+)/g)];
        for (const m of matches) portSet.add(parseInt(m[1], 10));

        if (isMcClient) {
          foundMcClient = true;
          if (/LISTEN/.test(line)) {
            const m = line.match(/127\.0\.0\.1:(\d+)\s*\(LISTEN\)/);
            if (m) mcListenPorts.push(parseInt(m[1], 10));
          }
        }
      }

      if (!foundMcClient) {
        return reject(new Error('MC_Client not found. Is MIOConsole3d running?'));
      }

      const serverPorts = [...portSet];
      const serverPort  = mcListenPorts[0] || serverPorts[0];

      // Log for diagnostics
      console.log(`[discovery] MC_Client listen: [${mcListenPorts.join(', ')}]  total ports: ${serverPorts.length}`);

      resolve({ serverPort, serverPorts, euControlPort: null });
    });
  });
}

module.exports = { discoverPorts };
