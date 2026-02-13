import miio from '@rifat/miio';
import type { Logger } from 'homebridge';

export interface DeviceProvider {
  /** Executes an operation against the device (with reconnect/timeout handling). */
  run<T>(
    label: string,
    fn: (device: any) => Promise<T> | T,
    opts?: { logFailure?: boolean; timeoutMs?: number },
  ): Promise<T>;

  /** Subscribe to successful (re)connect events. */
  onConnected(cb: (device: any) => void): void;
}

export interface ConnectionOptions {
  /**
   * Max time allowed for a single device operation (eg. setPower, setMode, getProperty).
   * If exceeded, we invalidate the session and reconnect on the next attempt.
   */
  operationTimeoutMs: number;

  /**
   * Max time allowed for establishing a miIO session (miio.device()).
   * If exceeded, connection is treated as failed and retried later.
   */
  connectTimeoutMs: number;

  /** Backoff delay after a failed connect attempt. */
  retryDelayMs: number;

  /** Small jitter before an immediate retry, to avoid hammering the device. */
  reconnectJitterMs: number;

  /**
   * Optional keep-alive ping interval. When > 0, we periodically ping the device
   * to detect power-off / Wi‑Fi drops earlier and proactively reconnect in the background.
   */
  keepAliveIntervalMs: number;
}

const DEFAULTS: ConnectionOptions = {
  operationTimeoutMs: 5000,
  connectTimeoutMs: 5000,
  retryDelayMs: 8000,
  reconnectJitterMs: 250,
  keepAliveIntervalMs: 0,
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function asError(e: unknown): Error {
  if (e instanceof Error) {
    return e;
  }

  // Some libraries (including miio) occasionally reject with `undefined` / `null`.
  if (e === undefined) {
    return new Error('Unknown error (undefined)');
  }

  if (e === null) {
    return new Error('Unknown error (null)');
  }

  if (typeof e === 'string') {
    return new Error(e);
  }

  try {
    const s = JSON.stringify(e);
    // JSON.stringify can return undefined (eg. for functions).
    return new Error(s === undefined ? String(e) : s);
  } catch {
    return new Error(String(e));
  }
}

async function withTimeout<T>(p: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      p,
      new Promise<T>((_, reject) => {
        t = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (t) clearTimeout(t);
  }
}

export class MiioDeviceConnection implements DeviceProvider {
  // Device + connect state
  private device: any | null = null;
  private connecting: Promise<any> | null = null;
  private nextConnectAttemptAt = 0;

  // Callbacks invoked after connect
  private readonly connectedCallbacks: Array<(device: any) => void> = [];

  // Keep-alive timer (optional)
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null;

  // Immutable inputs
  private readonly log: Logger;
  private readonly name: string;
  private readonly address: string;
  private readonly token: string;
  private readonly opts: ConnectionOptions;

  // Public API (assigned as closures in constructor to avoid any "this" binding issues)
  public run: DeviceProvider['run'];
  public onConnected: DeviceProvider['onConnected'];

  constructor(
    log: Logger,
    name: string,
    address: string,
    token: string,
    opts?: Partial<ConnectionOptions>,
  ) {
    this.log = log;
    this.name = name;
    this.address = address;
    this.token = token;
    this.opts = { ...DEFAULTS, ...(opts ?? {}) };

    // IMPORTANT: expose run/onConnected as closures, so they are safe even if extracted and called unbound.
    this.onConnected = (cb) => {
      this.connectedCallbacks.push(cb);
    };

    this.run = async <T>(
      label: string,
      fn: (device: any) => Promise<T> | T,
      opts?: { logFailure?: boolean; timeoutMs?: number },
    ): Promise<T> => {
      const timeoutMs = opts?.timeoutMs ?? this.opts.operationTimeoutMs;
      const logFailure = opts?.logFailure !== false;

      const exec = async (): Promise<T> => {
        const dev = await this.getDevice();
        // Guard the actual miIO call with an operation timeout.
        return await withTimeout(Promise.resolve(fn(dev)), timeoutMs, `[${this.name}] ${label}`);
      };

      try {
        return await exec();
      } catch (e) {
        const err = asError(e);

        // Log once (unless suppressed), invalidate the session, then try a quick reconnect + retry.
        if (logFailure) {
          this.log.warn(`[${this.name}] ${label} failed (${err.message}); will reconnect`);
        }
        this.invalidate(err);

        // Tiny delay to avoid immediate hammering.
        await sleep(this.opts.reconnectJitterMs);

        try {
          return await exec();
        } catch {
          // Keep the original error (it explains the initial failure).
          throw err;
        }
      }
    };

    // Optional background keep-alive: helps detect power-off / Wi‑Fi issues and can reconnect without waiting
    // for a HomeKit action.
    this.startKeepAlive();
  }

  private startKeepAlive(): void {
    if (this.keepAliveTimer) return;
    if (!this.opts.keepAliveIntervalMs || this.opts.keepAliveIntervalMs <= 0) return;

    // Announce keep-alive once per device. This helps verify that the option is
    // actually being applied from config.
    this.log.info(
      `[${this.name}] keepAlive enabled: interval=${this.opts.keepAliveIntervalMs}ms, timeout=${this.opts.operationTimeoutMs}ms`,
    );

    const tick = async () => {
      try {
        const dev = await this.getDevice();
        await withTimeout(this.ping(dev), this.opts.operationTimeoutMs, `[${this.name}] keepalive`);
      } catch (e) {
        const err = asError(e);

        // Avoid spamming logs while we're in the backoff window.
        if (err.message.includes('reconnect delayed')) return;

        this.log.warn(`[${this.name}] keepalive failed (${err.message}); will reconnect`);
        this.invalidate(err);
      }
    };

    // Kick an early tick soon after start, so power/network drops are detected
    // quickly (and so we get a "Connected" log line without waiting a full interval).
    setTimeout(() => void tick(), 1500);

    this.keepAliveTimer = setInterval(() => void tick(), this.opts.keepAliveIntervalMs);
  }

  private async ping(device: any): Promise<void> {
    // Best-effort ping: different miIO drivers expose different APIs.
    // We prefer a *real* network round-trip (not cached helpers).
    //
    // NOTE: @rifat/miio sometimes rejects with `undefined`, so callers should
    // treat any error as a disconnect signal.

    let lastErr: unknown;

    const tryCall = async (fn: () => Promise<unknown>): Promise<boolean> => {
      try {
        await fn();
        return true;
      } catch (e) {
        lastErr = e;
        return false;
      }
    };

    // 1) Generic miIO.info is widely supported and should always hit the network.
    if (typeof device.call === 'function') {
      if (await tryCall(() => device.call('miIO.info', []))) return;
      if (await tryCall(() => device.call('miIO.info'))) return;
      // 2) Fallback to get_prop (common for air purifiers).
      if (await tryCall(() => device.call('get_prop', ['power']))) return;
      if (await tryCall(() => device.call('get_prop', 'power'))) return;
    }

    // 3) Model helpers (may still hit the network on many drivers).
    if (typeof device.getProperty === 'function') {
      if (await tryCall(() => device.getProperty('power'))) return;
    }

    if (typeof device.power === 'function') {
      if (await tryCall(() => device.power())) return;
    }

    // If no known ping method exists, or everything failed, throw so we can
    // invalidate the session and reconnect on the next request.
    if (lastErr) {
      throw lastErr;
    }

    throw new Error('No supported ping method found');
  }

  private handleDisconnect(reason: string, err?: unknown): void {
    const msg = err ? `${reason} (${asError(err).message})` : reason;
    this.log.warn(`[${this.name}] miIO session disconnected: ${msg}; will reconnect`);
    this.invalidate(err);
  }

  private async connectOnce(): Promise<any> {
    // Establish a fresh miIO session (guard with connect timeout).
		// NOTE: @rifat/miio has incomplete typings (often inferred as `{}`), which breaks strict TS builds
		// when we try to access event methods like `.on(...)`.
		// Cast to `any` so we can attach listeners in a best-effort way.
		const dev: any = await withTimeout<any>(
			(miio.device({ address: this.address, token: this.token }) as Promise<any>),
      this.opts.connectTimeoutMs,
      `[${this.name}] connect`,
    );

    // Some miio implementations expose .on(). Attach best-effort lifecycle listeners.
    if (dev && typeof dev.on === 'function') {
      dev.on('disconnect', () => this.handleDisconnect('disconnect'));
      dev.on('close', () => this.handleDisconnect('close'));
      dev.on('error', (e: unknown) => this.handleDisconnect('error', e));
    }

    return dev;
  }

  private invalidate(_err?: unknown): void {
    try {
      if (this.device) {
        // Try to tear down underlying resources (best effort).
        if (typeof this.device.destroy === 'function') this.device.destroy();
        if (this.device.socket && typeof this.device.socket.destroy === 'function') this.device.socket.destroy();
      }
    } catch {
      // Ignore cleanup failures.
    }

    this.device = null;
    this.connecting = null;
  }

  private async getDevice(): Promise<any> {
    // Reuse existing session if present.
    if (this.device) return this.device;

    // Reuse in-flight connect attempt.
    if (this.connecting) return await this.connecting;

    const now = Date.now();
    if (now < this.nextConnectAttemptAt) {
      const waitMs = this.nextConnectAttemptAt - now;
      throw new Error(`[${this.name}] reconnect delayed (${waitMs}ms remaining)`);
    }

    // Start new connect attempt.
    this.connecting = this.connectOnce();

    try {
      const dev = await this.connecting;
      this.device = dev;
      this.connecting = null;
      this.nextConnectAttemptAt = 0;

      // Log successful connection (helps when debugging power/network drops).
      this.log.info(`Connected to "${this.name}" @ ${this.address}!`);

      // Notify subscribers.
      for (const cb of this.connectedCallbacks) {
        try {
          cb(dev);
        } catch {
          // Ignore callback failures.
        }
      }

      return dev;
    } catch (e) {
      const err = asError(e);

      this.connecting = null;
      this.device = null;

      // Back off a bit to avoid spamming the device/network.
      this.nextConnectAttemptAt = Date.now() + this.opts.retryDelayMs;

      throw err;
    }
  }
}
