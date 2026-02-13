import miio from '@takenek/miio';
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

  // Some libraries (including @takenek/miio) occasionally reject with `undefined` / `null`.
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
    if (t) {
      clearTimeout(t);
    }
  }
}

export class MiioDeviceConnection implements DeviceProvider {
  // Device + connect state
  private device: any | null = null;
  private connecting: Promise<any> | null = null;
  private nextConnectAttemptAt = 0;

  /**
   * Monotonically increasing generation counter.
   * Incremented every time a NEW connection is established. Prevents stale
   * disconnect/close/error event handlers (from old devices) from invalidating
   * a newer, healthy connection.
   */
  private connectionGen = 0;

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
    if (this.keepAliveTimer) {
      return;
    }
    if (!this.opts.keepAliveIntervalMs || this.opts.keepAliveIntervalMs <= 0) {
      return;
    }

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
        if (err.message.includes('reconnect delayed')) {
          return;
        }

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
    // NOTE: @takenek/miio sometimes rejects with `undefined`, so callers should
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
      if (await tryCall(() => device.call('miIO.info', []))) {
        return;
      }
      if (await tryCall(() => device.call('miIO.info'))) {
        return;
      }
      // 2) Fallback to get_prop (common for air purifiers).
      if (await tryCall(() => device.call('get_prop', ['power']))) {
        return;
      }
      if (await tryCall(() => device.call('get_prop', 'power'))) {
        return;
      }
    }

    // 3) Model helpers (may still hit the network on many drivers).
    if (typeof device.getProperty === 'function') {
      if (await tryCall(() => device.getProperty('power'))) {
        return;
      }
    }

    if (typeof device.power === 'function') {
      if (await tryCall(() => device.power())) {
        return;
      }
    }

    // If no known ping method exists, or everything failed, throw so we can
    // invalidate the session and reconnect on the next request.
    if (lastErr) {
      throw lastErr;
    }

    throw new Error('No supported ping method found');
  }

  /**
   * Best-effort device cleanup. Destroys the miIO session and its underlying socket.
   * Also removes all event listeners to prevent memory leaks from old connections.
   * Safe to call with null/undefined.
   */
  private destroyDevice(dev: any): void {
    if (!dev) {
      return;
    }
    try {
      if (typeof dev.removeAllListeners === 'function') {
        dev.removeAllListeners();
      }
    } catch {
      // Ignore cleanup failures.
    }
    try {
      if (typeof dev.destroy === 'function') {
        dev.destroy();
      }
    } catch {
      // Ignore cleanup failures.
    }
    try {
      if (dev.socket && typeof dev.socket.destroy === 'function') {
        dev.socket.destroy();
      }
    } catch {
      // Ignore cleanup failures.
    }
  }

  private handleDisconnect(gen: number, reason: string, err?: unknown): void {
    // Only act if the event matches the current connection generation.
    // Without this guard, a late event from an old (destroyed) device could
    // invalidate a newer, healthy connection.
    if (gen !== this.connectionGen) {
      return;
    }

    const msg = err ? `${reason} (${asError(err).message})` : reason;
    this.log.warn(`[${this.name}] miIO session disconnected: ${msg}; will reconnect`);
    this.invalidate(err);
  }

  private async connectOnce(gen: number): Promise<any> {
    // Track whether the connection attempt timed out. If it did, and the
    // underlying miio.device() promise resolves later, we destroy the resulting
    // "zombie" device to prevent socket/resource leaks.
    let timedOut = false;

    const rawPromise = miio.device({
      address: this.address,
      token: this.token,
    }) as Promise<any>;

    // Safety net: destroy zombie connections that resolve after a timeout.
    rawPromise
      .then((dev) => {
        if (timedOut) {
          this.log.debug(
            `[${this.name}] Destroying zombie miIO session (connected after timeout)`,
          );
          this.destroyDevice(dev);
        }
      })
      .catch(() => {
        /* swallow — the main path handles the error */
      });

    try {
      // NOTE: @takenek/miio has incomplete typings (often inferred as `{}`), which
      // breaks strict TS builds when we try to access event methods like `.on(...)`.
      // Cast to `any` so we can attach listeners in a best-effort way.
      const dev: any = await withTimeout<any>(
        rawPromise,
        this.opts.connectTimeoutMs,
        `[${this.name}] connect`,
      );

      // Attach best-effort lifecycle listeners scoped to this connection generation.
      // If the device fires these events after a newer connection is established,
      // the generation check in handleDisconnect() will ignore them.
      if (dev && typeof dev.on === 'function') {
        dev.on('disconnect', () => this.handleDisconnect(gen, 'disconnect'));
        dev.on('close', () => this.handleDisconnect(gen, 'close'));
        dev.on('error', (e: unknown) => this.handleDisconnect(gen, 'error', e));
      }

      return dev;
    } catch (e) {
      // Mark as timed out so the cleanup handler above can destroy
      // the device if/when it eventually connects.
      timedOut = true;
      throw e;
    }
  }

  private invalidate(_err?: unknown): void {
    const dev = this.device;
    this.device = null;
    this.connecting = null;
    this.destroyDevice(dev);
  }

  private async getDevice(): Promise<any> {
    // Reuse existing session if present.
    if (this.device) {
      return this.device;
    }

    // Reuse in-flight connect attempt (with a safety timeout to prevent
    // infinite hangs if the inner promise somehow stalls).
    if (this.connecting) {
      try {
        return await withTimeout(
          this.connecting,
          this.opts.connectTimeoutMs + 2000,
          `[${this.name}] wait for in-flight connect`,
        );
      } catch {
        // The in-flight promise is stuck or failed. Clear it and fall through
        // to start a fresh connection attempt.
        this.connecting = null;
      }
    }

    const now = Date.now();
    if (now < this.nextConnectAttemptAt) {
      const waitMs = this.nextConnectAttemptAt - now;
      throw new Error(`[${this.name}] reconnect delayed (${waitMs}ms remaining)`);
    }

    // Increment generation for the new connection.
    const gen = ++this.connectionGen;

    // Start new connect attempt.
    this.connecting = this.connectOnce(gen);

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
