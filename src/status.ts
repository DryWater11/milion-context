import { createConfig } from './config.ts';
import { connectionStatus, piStatus } from './connect.ts';
import { PortBusy, status } from './lifetime.ts';

function uptime(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) return `${Math.floor(hours / 24)}d ${hours % 24}h`;
  if (hours) return `${hours}h ${minutes % 60}m`;
  if (minutes) return `${minutes}m ${Math.floor(seconds % 60)}s`;
  return `${Math.floor(seconds)}s`;
}

async function proxyStatus(port: number | undefined, connected: boolean, pi: boolean, problems: string[]) {
  if (port === undefined) return 'unknown (check global config)';
  try {
    const proxy = await status(port);
    if (proxy) {
      const version = /^\d+\.\d+\.\d+$/.test(proxy.version) ? proxy.version : 'unknown';
      return `running on port ${port}, version ${version}, uptime ${uptime(proxy.uptime)}`;
    }
    if (connected || pi) problems.push(`Proxy is down; it starts with the next ${pi ? 'pi ' : ''}session, or run mc start.`);
    return `not running (port ${port})`;
  } catch (error) {
    if (error instanceof PortBusy) {
      problems.push(`Free port ${port} or change the configured port.`);
      return `port ${port} held by another program`;
    }
    problems.push(`Check the program on port ${port} and retry mc status.`);
    return `no answer on port ${port}`;
  }
}

export async function reportStatus() {
  const problems: string[] = [];
  const { port, files } = createConfig().inspect(process.cwd(), problems);
  const connection = connectionStatus(port, problems);
  const pi = piStatus(problems);
  const proxy = await proxyStatus(port, connection.connected, pi.connected, problems);
  console.log(`Connected: ${connection.text}`);
  console.log(`pi: ${pi.text}`);
  console.log(`Proxy: ${proxy}`);
  console.log(`Config: ${files.join(', ') || 'none'}`);
  if (!problems.length) return 0;
  console.log('Problems:');
  for (const problem of problems) console.log(`- ${problem}`);
  return 1;
}
