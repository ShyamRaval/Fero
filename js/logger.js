/* Fero Structured Ring-Buffer Event Logger */

const MAX_ENTRIES = 1500;

class Logger {
  constructor() {
    this.entries = [];
    this.listeners = new Set();
    this.seq = 0;
  }

  log(level, category, message, detail = null) {
    const entry = {
      id: ++this.seq,
      ts: Date.now(),
      level,
      category,
      message: String(message),
      detail: detail !== undefined && detail !== null ? safeCloneDetail(detail) : null,
    };
    this.entries.push(entry);
    if (this.entries.length > MAX_ENTRIES) {
      this.entries.splice(0, this.entries.length - MAX_ENTRIES);
    }
    for (const fn of this.listeners) {
      try {
        fn(entry);
      } catch {
        // Never break caller because of listener error
      }
    }
    if (level === 'error') {
      console.error(`[Fero:${category}]`, message, detail ?? '');
    }
    return entry;
  }

  info(category, message, detail) { return this.log('info', category, message, detail); }
  warn(category, message, detail) { return this.log('warn', category, message, detail); }
  error(category, message, detail) { return this.log('error', category, message, detail); }
  proto(category, message, detail) { return this.log('proto', category, message, detail); }
  storage(category, message, detail) { return this.log('storage', category, message, detail); }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  clear() {
    this.entries = [];
    for (const fn of this.listeners) {
      try { fn({ cleared: true }); } catch { /* noop */ }
    }
  }

  snapshot() {
    return this.entries.slice();
  }

  toJsonl() {
    return this.entries.map((e) => JSON.stringify(e)).join('\n');
  }
}

function safeCloneDetail(val) {
  if (val instanceof Error) {
    return { name: val.name, message: val.message };
  }
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
    return val;
  }
  try {
    return JSON.parse(JSON.stringify(val));
  } catch {
    return String(val);
  }
}

export const logger = new Logger();
