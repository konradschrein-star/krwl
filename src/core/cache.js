import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Lightweight disk cache keyed by SHA-256 of (namespace, key).
 * Resumable crawls read previously fetched pages without re-hitting hosts.
 */
export class DiskCache {
  /**
   * @param {{ dir?: string, ttlMs?: number, enabled?: boolean }} [options]
   */
  constructor(options = {}) {
    this.dir = options.dir || path.join(process.cwd(), '.krwl', 'cache');
    this.ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : 7 * 24 * 60 * 60 * 1000;
    const envDisabled = process.env.KRWL_NO_CACHE === '1';
    this.enabled = options.enabled !== undefined ? Boolean(options.enabled) : !envDisabled;
  }

  /**
   * @param {string} namespace
   * @param {string} key
   * @returns {string}
   */
  filePath(namespace, key) {
    const hash = crypto.createHash('sha256').update(`${namespace}::${key}`).digest('hex');
    return path.join(this.dir, namespace, hash.slice(0, 2), `${hash}.json`);
  }

  /**
   * @param {string} namespace
   * @param {string} key
   * @returns {any | null}
   */
  get(namespace, key) {
    if (!this.enabled) return null;
    try {
      const fp = this.filePath(namespace, key);
      if (!fs.existsSync(fp)) return null;
      const stat = fs.statSync(fp);
      if (this.ttlMs > 0 && Date.now() - stat.mtimeMs > this.ttlMs) {
        return null;
      }
      return JSON.parse(fs.readFileSync(fp, 'utf8'));
    } catch {
      return null;
    }
  }

  /**
   * @param {string} namespace
   * @param {string} key
   * @param {any} value
   */
  set(namespace, key, value) {
    if (!this.enabled) return;
    try {
      const fp = this.filePath(namespace, key);
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      fs.writeFileSync(fp, JSON.stringify(value));
    } catch {
      // Cache writes are best-effort; never fail a crawl on disk cache error.
    }
  }

  /**
   * @param {string} namespace
   * @param {string} key
   */
  delete(namespace, key) {
    try {
      const fp = this.filePath(namespace, key);
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    } catch {
      // ignore
    }
  }
}
