import net from 'net';
import { vi } from 'vitest';

// Backend/.env holds production settings. Tests must never read it or reach anything outside this computer.
vi.mock('dotenv', () => { const config = () => ({ parsed: {} }); return { config, default: { config } }; });

const local = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0']);
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof first === 'object' ? first?.host : typeof args[1] === 'string' ? args[1] : undefined;
  if (host && !local.has(host)) {
    console.error(`[tests] Blocked a connection to ${host}`);
    queueMicrotask(() => this.destroy(new Error(`Tests may not connect to ${host}`)));
    return this;
  }
  return (connect as any).apply(this, args);
} as any;
