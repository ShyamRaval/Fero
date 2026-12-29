/* Fero Native Release Update Checker — Zero-Cost GitHub Releases + Tauri Desktop Updater */
import { logger } from './logger.js';

export const RELEASE_LATEST_JSON = 'https://github.com/ShyamRaval/Fero/releases/latest/download/latest.json';
export const RELEASE_LATEST_PAGE = 'https://github.com/ShyamRaval/Fero/releases/latest';

export function isTauriRuntime() {
  return Boolean(window.__TAURI__?.core?.invoke);
}

export function isTauriDesktop() {
  return isTauriRuntime() && !/Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
}

export function isTauriAndroid() {
  return isTauriRuntime() && /Android/i.test(navigator.userAgent);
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

export async function checkForAppUpdate(currentVersion) {
  // Desktop Tauri app: prefer Ed25519 signature-verified updater IPC when configured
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
      logger.warn('app', 'Signed updater check skipped; falling back to latest.json', err?.message || err);
    }
  }

  // Fallback for unsigned desktop builds & Android APK: read-only GitHub Releases latest.json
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
      const platforms = data?.platforms || {};
      let downloadUrl = RELEASE_LATEST_PAGE;
      if (isTauriAndroid() && platforms['android-aarch64']?.url) {
        downloadUrl = platforms['android-aarch64'].url;
      } else if (/Windows/i.test(navigator.userAgent) && platforms['windows-x86_64']?.url) {
        downloadUrl = platforms['windows-x86_64'].url;
      } else if (/Mac/i.test(navigator.userAgent) && platforms['darwin-x86_64']?.url) {
        downloadUrl = platforms['darwin-x86_64'].url;
      } else if (/Linux/i.test(navigator.userAgent) && platforms['linux-x86_64']?.url) {
        downloadUrl = platforms['linux-x86_64'].url;
      }
      return {
        available: true,
        version: remoteVer,
        notes: data?.notes || '',
        source: isTauriAndroid() ? 'android' : 'github',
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
  if (!isTauriDesktop()) throw new Error('In-app auto-install is desktop only.');
  return window.__TAURI__.core.invoke('install_update');
}
