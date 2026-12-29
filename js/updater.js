/* Fero Release Update Checker — Zero-Cost GitHub Releases + Tauri Desktop Updater */
import { logger } from './logger.js';

export const RELEASE_LATEST_JSON = 'https://github.com/ShyamRaval/Fero/releases/latest/download/latest.json';
export const RELEASE_LATEST_PAGE = 'https://github.com/ShyamRaval/Fero/releases/latest';

export function isNativeRuntime() {
  return Boolean(
    window.__TAURI__?.core?.invoke ||
    document.querySelector('meta[name="fero-native"]')
  );
}

export function isTauriDesktop() {
  return Boolean(window.__TAURI__?.core?.invoke) && !/Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
}

export function isNativeAndroid() {
  return /Android/i.test(navigator.userAgent) && isNativeRuntime();
}

export function compareVersions(a, b) {
  const clean = (v) => String(v || '0').trim().replace(/^v/i, '').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
  const pa = clean(a);
  const pb = clean(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

/**
 * Checks GitHub Releases (or Tauri signed updater on desktop) for a newer version.
 * Fails silently offline so offline-first usage is never interrupted.
 */
export async function checkForAppUpdate(currentVersion) {
  // Desktop Tauri app: prefer Ed25519 signature-verified updater IPC
  if (isTauriDesktop()) {
    try {
      const res = await window.__TAURI__.core.invoke('check_for_updates');
      if (res && res.available && res.version && compareVersions(res.version, currentVersion) > 0) {
        return {
          available: true,
          version: String(res.version),
          notes: res.notes || '',
          source: 'tauri',
          url: RELEASE_LATEST_PAGE,
        };
      }
      if (res && res.checked) {
        return { available: false, checked: true, source: 'tauri' };
      }
    } catch (err) {
      logger.warn('app', 'Desktop updater check unavailable, falling back to release metadata', err?.message || err);
    }
  }

  // Fallback / Android APK / manual Settings check: read-only latest.json from GitHub Releases
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { available: false, checked: false, offline: true };
  }

  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), 6000) : null;
  try {
    const resp = await fetch(RELEASE_LATEST_JSON, {
      cache: 'no-store',
      signal: ctrl?.signal,
    });
    if (!resp.ok) return { available: false, checked: true, status: resp.status };
    const data = await resp.json();
    const remoteVer = String(data?.version || '').replace(/^v/i, '');
    if (remoteVer && compareVersions(remoteVer, currentVersion) > 0) {
      // Pick Android APK asset when available
      let downloadUrl = RELEASE_LATEST_PAGE;
      if (isNativeAndroid() && data?.platforms?.['android-aarch64']?.url) {
        downloadUrl = data.platforms['android-aarch64'].url;
      } else if (data?.url) {
        downloadUrl = data.url;
      }
      return {
        available: true,
        version: remoteVer,
        notes: data?.notes || '',
        source: isNativeAndroid() ? 'android' : 'github',
        url: downloadUrl,
      };
    }
    return { available: false, checked: true, source: 'github' };
  } catch {
    return { available: false, checked: false, offline: true };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function installTauriUpdate() {
  if (!isTauriDesktop()) throw new Error('In-app auto-install is available in the desktop app.');
  return window.__TAURI__.core.invoke('install_update');
}
