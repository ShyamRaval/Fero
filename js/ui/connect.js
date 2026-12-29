/* Fero Simplified Connect Modal — Multi-Peer Hub, Auto-Discovery & Compact QR Invite/Reply */
import { el, clearEl, copyText, downloadBlob, formatBytes } from '../utils.js';
import { createQrSvgElement } from '../qr.js';
import { buildJoinUrl, decodeSignal } from '../codec.js';
import { deviceColor, deviceInitials } from '../names.js';
import { isNativeRuntime } from '../updater.js';
import { icon } from './icons.js';

export function openConnectModal({
  peerManager,
  prefillOffer = '',
  getSettings,
  onExportVaultZip,
  onToast,
}) {
  // views: 'home' | 'invite' | 'join' | 'reply'
  let view = prefillOffer ? 'reply' : 'home';
  let inviteSession = null;
  let joinSession = null;
  let offerSignal = null;
  let answerSignal = null;
  let replyPeerName = '';
  let cameraStream = null;
  let scanRaf = 0;

  const stopCamera = () => {
    if (scanRaf) { cancelAnimationFrame(scanRaf); scanRaf = 0; }
    if (cameraStream) {
      cameraStream.getTracks().forEach((t) => t.stop());
      cameraStream = null;
    }
  };

  const close = () => {
    stopCamera();
    unsubDisc();
    unsubLan();
    unsubState();
    unsubPeers();
    backdrop.remove();
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (ev) => {
    if (ev.key === 'Escape') close();
  };
  document.addEventListener('keydown', onKey);

  const settings = getSettings();
  const internetEnabled = Boolean(settings.devUnlocked && settings.usePublicStun);
  const isNative = isNativeRuntime();

  const updateBadge = (lanActive) => {
    if (internetEnabled) {
      identityBadge.className = 'badge warn';
      identityBadge.textContent = 'Internet STUN';
      identityBadge.title = 'Cross-network STUN enabled in Developer Mode';
    } else if (isNative) {
      identityBadge.className = 'badge ok';
      identityBadge.textContent = lanActive ? 'Native · LAN On' : 'Native · mDNS';
      identityBadge.title = 'Embedded local Wi-Fi hub & mDNS auto-discovery active';
    } else if (lanActive) {
      identityBadge.className = 'badge ok';
      identityBadge.textContent = 'LAN Hub · On';
      identityBadge.title = 'Local Wi-Fi auto-discovery active (closes when tab closes)';
    } else {
      identityBadge.className = 'badge';
      identityBadge.textContent = 'Offline / LAN';
      identityBadge.title = 'Offline / local Wi-Fi only — zero external servers';
    }
  };

  const identityBadge = el('span', { class: 'badge' });
  updateBadge(Boolean(peerManager.lanHub?.active));

  const identityRow = el('div', { class: 'identity-strip' },
    el('div', {
      class: 'device-avatar',
      style: { background: deviceColor(settings.deviceId) },
    }, deviceInitials(settings.deviceName)),
    el('div', { class: 'identity-info' },
      el('span', { class: 'identity-label' }, 'This device'),
      el('strong', { class: 'identity-name' }, settings.deviceName)
    ),
    identityBadge
  );

  const statusLine = el('div', { class: 'callout info hidden' });
  const setStatus = (msg, kind = 'info') => {
    if (!msg) {
      statusLine.classList.add('hidden');
      return;
    }
    statusLine.className = `callout ${kind}`;
    clearEl(statusLine);
    statusLine.appendChild(icon(kind === 'ok' ? 'check' : 'info', 15));
    statusLine.appendChild(el('span', null, msg));
  };

  const contentEl = el('div', { class: 'connect-content' });

  function renderQrInto(box, token, placeholderText = 'Preparing QR code…') {
    clearEl(box);
    if (!token) {
      box.appendChild(el('div', { class: 'qr-box-placeholder' }, placeholderText));
      return null;
    }
    const qr = createQrSvgElement(token, 2);
    if (!qr) {
      box.appendChild(el('div', { class: 'qr-box-placeholder' }, 'Too large for QR — use Copy Link or Save File below.'));
      return null;
    }
    box.appendChild(qr.svg);
    return qr;
  }

  async function startCamera(camBox, onDecode) {
    stopCamera();
    if (!navigator.mediaDevices?.getUserMedia) {
      setStatus('Camera unavailable here. Paste the link or code, or pick the .fero file.', 'warn');
      return;
    }
    if (typeof window.BarcodeDetector === 'undefined') {
      setStatus('QR camera scanning is not supported in this browser. Paste the link or code, or import the .fero file.', 'warn');
      return;
    }
    try {
      const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
      cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      const video = el('video', { autoplay: true, muted: true, playsinline: true });
      video.srcObject = cameraStream;
      await video.play();
      clearEl(camBox);
      camBox.classList.remove('hidden');
      camBox.appendChild(video);

      const tick = async () => {
        if (!cameraStream) return;
        try {
          const codes = await detector.detect(video);
          if (codes.length > 0 && codes[0].rawValue) {
            stopCamera();
            camBox.classList.add('hidden');
            clearEl(camBox);
            onDecode(codes[0].rawValue);
            return;
          }
        } catch { /* keep scanning */ }
        scanRaf = requestAnimationFrame(tick);
      };
      scanRaf = requestAnimationFrame(tick);
    } catch (err) {
      stopCamera();
      setStatus(`Could not open camera: ${err.message || err}`, 'warn');
    }
  }

  function pickSignalFile(onText) {
    const inp = el('input', { type: 'file', accept: '.fero,.json,.txt', class: 'hidden' });
    inp.onchange = async () => {
      const f = inp.files?.[0];
      if (!f) return;
      onText(await f.text());
    };
    document.body.appendChild(inp);
    inp.click();
    setTimeout(() => inp.remove(), 30000);
  }

  async function handleSmartPaste(rawText) {
    const val = String(rawText || '').trim();
    if (!val) return;
    try {
      const decoded = await decodeSignal(val);
      if (decoded.t === 'answer') {
        const pending = peerManager.pendingInviteSession;
        if (!pending) throw new Error('Create an Invite first before applying a Reply code.');
        setStatus('Connecting…', 'info');
        await pending.transport.applyAnswer(val);
      } else {
        await acceptInviteAndShowReply(val);
      }
    } catch (err) {
      setStatus(err.message || 'Could not read that code.', 'warn');
    }
  }

  async function acceptInviteAndShowReply(inviteToken) {
    stopCamera();
    view = 'reply';
    clearEl(contentEl);
    setStatus('Preparing your reply code…', 'info');
    const qrBox = el('div', { class: 'qr-box qr-box-lg' });
    renderQrInto(qrBox, '', 'Generating reply QR…');
    contentEl.appendChild(el('div', { class: 'qr-center-stack' }, qrBox));

    if (joinSession && !joinSession.transport.isOpen) {
      peerManager.discardSessionIfUnconnected(joinSession);
    }
    joinSession = peerManager.createJoinSession();
    try {
      answerSignal = await joinSession.transport.acceptOfferAndCreateAnswer(inviteToken);
      replyPeerName = answerSignal.peerName || 'the other device';
      setStatus(`Almost done! Show or send this reply back to ${replyPeerName}.`, 'ok');
      renderReplyView();
    } catch (err) {
      peerManager.discardSessionIfUnconnected(joinSession);
      joinSession = null;
      setStatus(err.message || 'That invite link is invalid or expired.', 'warn');
      view = 'join';
      renderJoinView();
    }
  }

  async function startInviteFlow(forceNew = false) {
    stopCamera();
    view = 'invite';
    setStatus('', 'info');
    if (forceNew) offerSignal = null;
    inviteSession = peerManager.getOrCreateInviteSession(forceNew);
    if (inviteSession.transport.lastLocalSignal?.type === 'offer' && !forceNew) {
      offerSignal = inviteSession.transport.lastLocalSignal;
      renderInviteView();
      return;
    }
    renderInviteView();
    try {
      setStatus('Creating a private local invite…', 'info');
      offerSignal = await inviteSession.transport.createOfferInvite();
      setStatus('Ready! Scan this on the other device, then paste or scan its reply below.', 'ok');
      if (view === 'invite') renderInviteView();
    } catch (err) {
      setStatus(err.message || 'Could not create invite.', 'warn');
    }
  }

  function renderDisconnectFooter() {
    const existing = backdrop.querySelector('.modal-footer-disconnect');
    if (existing) existing.remove();
    const count = peerManager.connectedCount;
    if (count > 0) {
      footerEl.insertBefore(
        el('button', {
          class: 'btn btn-danger-soft btn-sm modal-footer-disconnect',
          style: { marginRight: 'auto' },
          onClick: () => { peerManager.disconnectAll(); close(); },
        }, icon('unlink', 14), count > 1 ? `Disconnect all (${count})` : 'Disconnect'),
        footerEl.firstChild
      );
    }
  }

  function renderHomeView() {
    clearEl(contentEl);
    renderDisconnectFooter();
    const connected = peerManager.getConnectedSessions();
    const peers = peerManager.getDiscoveredPeers();
    const isLan = Boolean(peerManager.lanHub?.active);

    // Connected devices summary (supports multiple simultaneous connections)
    if (connected.length > 0) {
      const connList = el('div', { class: 'peer-list' });
      for (const s of connected) {
        const name = s.remoteInfo?.deviceName || s.peerName || 'Peer';
        const modeTxt = s.transport.mode === 'broadcast' ? 'Same-device tab' : (internetEnabled ? 'Direct P2P (STUN)' : 'Direct LAN');
        connList.appendChild(
          el('div', { class: 'peer-item' },
            el('div', { class: 'row-inline', style: { minWidth: 0, flexWrap: 'nowrap' } },
              el('div', {
                class: 'device-avatar sm',
                style: { background: deviceColor(s.peerId || s.key) },
              }, deviceInitials(name)),
              el('div', { class: 'peer-item-info' },
                el('span', { class: 'peer-item-name' }, name),
                el('span', { class: 'peer-item-meta' }, modeTxt)
              )
            ),
            el('div', { class: 'row-inline', style: { gap: '4px', flexWrap: 'nowrap' } },
              el('button', {
                class: 'btn btn-secondary btn-sm',
                onClick: () => { peerManager.setActivePeer(s.key); close(); },
              }, 'Browse'),
              el('button', {
                class: 'btn-icon danger',
                title: `Disconnect ${name}`,
                'aria-label': `Disconnect ${name}`,
                onClick: () => { peerManager.disconnectPeer(s.key); renderHomeView(); },
              }, icon('unlink', 14))
            )
          )
        );
      }
      contentEl.appendChild(
        el('div', { class: 'connect-section' },
          el('div', { class: 'row-between' },
            el('span', { class: 'section-label' }, `Connected devices (${connected.length})`),
            el('span', { class: 'hint' }, 'You can add more below')
          ),
          connList
        )
      );
    }

    // LAN Hub Wi-Fi URL Card (shown when running via lan-hub.py or Tauri native embedded server)
    if (isLan && peerManager.lanHub.lanUrl) {
      const lanUrl = peerManager.lanHub.lanUrl;
      contentEl.appendChild(
        el('div', { class: 'step-card', style: { gap: '8px' } },
          el('div', { class: 'row-between' },
            el('span', { class: 'section-label' }, 'Open on other Wi-Fi devices'),
            !isNative ? el('button', {
              type: 'button',
              class: 'btn btn-danger-soft btn-sm',
              title: 'Close lan-hub.py and release port immediately',
              onClick: async () => {
                try {
                  await peerManager.lanHub.stopHub();
                  updateBadge(false);
                  setStatus('LAN Hub stopped and port released.', 'info');
                  renderHomeView();
                } catch (err) {
                  setStatus(err.message || 'Could not stop LAN Hub.', 'warn');
                }
              },
            }, 'Stop Hub') : null
          ),
          el('div', { class: 'row-inline', style: { justifyContent: 'space-between', flexWrap: 'nowrap' } },
            el('code', { class: 'mono', style: { fontSize: 'var(--text-sm)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, lanUrl),
            el('button', {
              type: 'button',
              class: 'btn btn-secondary btn-sm',
              onClick: async () => {
                await copyText(lanUrl);
                onToast('Wi-Fi URL copied', 'ok');
              },
            }, icon('copy', 12), 'Copy URL')
          ),
          el('span', { class: 'hint' },
            isNative
              ? 'Any phone or computer on this Wi-Fi can open that URL — no app install, camera, or pairing code needed.'
              : 'No camera or code needed — any device opening that URL appears below automatically. Hub closes when tabs close.'
          )
        )
      );
    }

    // Nearby devices (mDNS + LAN Hub + same-device BroadcastChannel tabs)
    const nearbyPeers = peers.filter((p) => !peerManager.isPeerConnected(p.id));
    const nearbySection = el('div', { class: 'connect-section' },
      el('div', { class: 'row-between' },
        el('span', { class: 'section-label' }, isLan || isNative ? 'Nearby devices (Wi-Fi & tabs)' : 'Open on this device'),
        peers.length === 0 ? el('button', {
          class: 'btn btn-ghost btn-sm',
          onClick: () => window.open(window.location.href.split('#')[0], '_blank', 'noopener'),
        }, icon('plus', 13), 'Open tab') : null
      )
    );

    if (nearbyPeers.length > 0) {
      const list = el('div', { class: 'peer-list' });
      for (const p of nearbyPeers) {
        const sub =
          p.via === 'mdns' ? `Native Fero · ${p.host || 'Wi-Fi'}` :
          p.via === 'lan' ? 'Same Wi-Fi · 1-tap connect' :
          'Same device tab';
        list.appendChild(
          el('div', { class: 'peer-item' },
            el('div', { class: 'row-inline', style: { minWidth: 0, flexWrap: 'nowrap' } },
              el('div', {
                class: 'device-avatar sm',
                style: { background: deviceColor(p.id) },
              }, deviceInitials(p.name)),
              el('div', { class: 'peer-item-info' },
                el('span', { class: 'peer-item-name' }, p.name),
                el('span', { class: 'peer-item-meta' }, sub)
              )
            ),
            el('button', {
              class: 'btn btn-primary btn-sm',
              onClick: async () => {
                try {
                  if (p.via === 'mdns' && p.url) {
                    window.open(p.url, '_blank', 'noopener');
                    setStatus(`Opening ${p.name} on your local network…`, 'info');
                    return;
                  }
                  setStatus(`Connecting to ${p.name}…`, 'info');
                  if (p.via === 'lan') {
                    await peerManager.connectLanPeer(p.id, p.name);
                  } else {
                    peerManager.connectBroadcastPeer(p.id, p.name);
                  }
                } catch (err) {
                  setStatus(err.message || 'Could not connect.', 'warn');
                }
              },
            }, p.via === 'mdns' ? 'Open' : 'Connect')
          )
        );
      }
      nearbySection.appendChild(list);
    } else {
      nearbySection.appendChild(
        el('p', { class: 'hint', style: { margin: 0 } },
          connected.length > 0 && peers.length > 0
            ? 'All discovered devices are already connected.'
            : isLan
              ? 'Waiting for another device to open the Wi-Fi URL above…'
              : 'Other Fero tabs on this device show up here automatically.'
        )
      );
    }
    contentEl.appendChild(nearbySection);

    // Primary 2-button cross-device flow (always available to add more peers simultaneously)
    const pairSection = el('div', { class: 'connect-section' },
      el('span', { class: 'section-label' }, connected.length > 0 ? 'Add another device' : (isLan ? 'Or pair manually' : 'Connect another phone or computer')),
      el('div', { class: 'connect-choice-grid' },
        el('button', {
          type: 'button',
          class: isLan || connected.length > 0 ? 'connect-choice' : 'connect-choice primary',
          onClick: () => startInviteFlow(false),
        },
          el('div', { class: 'choice-icon' }, icon('qr', 22)),
          el('strong', null, 'Invite a device'),
          el('span', null, 'Show a QR code or link')
        ),
        el('button', {
          type: 'button',
          class: 'connect-choice',
          onClick: () => { view = 'join'; setStatus('', 'info'); renderJoinView(); },
        },
          el('div', { class: 'choice-icon' }, icon('camera', 22)),
          el('strong', null, 'Join a device'),
          el('span', null, 'Scan QR or paste a link')
        )
      ),
      !isLan && !isNative ? el('div', { class: 'callout', style: { flexDirection: 'column', gap: '6px', alignItems: 'stretch' } },
        el('div', { style: { fontSize: 'var(--text-xs)', color: 'var(--text-secondary)' } },
          'Browsers cannot run local scripts or auto-scan Wi-Fi on their own. For 1-tap Wi-Fi discovery (no camera or codes), grab the Fero folder and run the launcher or:'
        ),
        el('div', { class: 'row-inline', style: { justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px' } },
          el('code', { class: 'mono', style: { fontSize: 'var(--text-xs)' } }, 'python3 lan-hub.py'),
          el('div', { class: 'row-inline', style: { gap: '4px' } },
            el('button', {
              type: 'button',
              class: 'btn btn-secondary btn-sm',
              onClick: async () => {
                await copyText('python3 lan-hub.py');
                onToast('Command copied', 'ok');
              },
            }, icon('copy', 12), 'Copy'),
            el('a', {
              href: 'https://github.com/ShyamRaval/Fero/archive/refs/heads/main.zip',
              target: '_blank',
              rel: 'noopener',
              class: 'btn btn-ghost btn-sm',
            }, icon('download', 12), 'Get ZIP')
          )
        )
      ) : null
    );
    contentEl.appendChild(pairSection);

    // Quiet offline zip fallback
    contentEl.appendChild(
      el('div', { class: 'connect-alt-row' },
        el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-sm',
          onClick: async () => {
            try {
              const info = await onExportVaultZip();
              if (info) setStatus(`Saved ${info.count} files (${formatBytes(info.bytes)}) as a .zip archive.`, 'ok');
            } catch (err) {
              setStatus(err.message || 'ZIP export failed.', 'warn');
            }
          },
        }, icon('archive', 13), 'No pairing? Export Vault as .zip')
      )
    );
  }

  function renderInviteView() {
    clearEl(contentEl);
    const qrBox = el('div', { class: 'qr-box qr-box-lg' });
    renderQrInto(qrBox, offerSignal?.token || '', 'Creating invite QR…');

    const camBox = el('div', { class: 'camera-scan-box hidden' });
    const replyIn = el('input', {
      type: 'text',
      class: 'input mono',
      style: { fontSize: 'var(--text-xs)' },
      placeholder: 'Paste their reply code here…',
    });

    const applyReply = async (val) => {
      const clean = String(val || '').trim();
      if (!clean) return;
      try {
        const pending = peerManager.pendingInviteSession;
        if (!pending) throw new Error('Invite session expired. Generate a new invite.');
        setStatus('Connecting…', 'info');
        await pending.transport.applyAnswer(clean);
      } catch (err) {
        setStatus(err.message || 'Could not read that reply.', 'warn');
      }
    };

    replyIn.addEventListener('paste', () => {
      setTimeout(() => { if (replyIn.value.trim()) applyReply(replyIn.value); }, 30);
    });

    contentEl.appendChild(
      el('div', { class: 'row-between' },
        el('button', {
          class: 'btn btn-ghost btn-sm',
          onClick: () => { stopCamera(); view = 'home'; setStatus('', 'info'); renderHomeView(); },
        }, icon('pull', 13), 'Back'),
        el('div', { class: 'row-inline', style: { gap: '6px' } },
          el('span', { class: 'badge' }, 'Step 1 of 2 · Show invite'),
          el('button', {
            class: 'btn btn-ghost btn-sm',
            title: 'Generate a fresh invite',
            onClick: () => startInviteFlow(true),
          }, icon('refresh', 12))
        )
      )
    );

    contentEl.appendChild(
      el('div', { class: 'qr-center-stack' },
        qrBox,
        el('div', { class: 'row-inline', style: { justifyContent: 'center' } },
          el('button', {
            class: 'btn btn-primary btn-sm',
            disabled: !offerSignal,
            onClick: async () => {
              if (!offerSignal) return;
              await copyText(buildJoinUrl(offerSignal.token));
              onToast('Invite link copied', 'ok');
            },
          }, icon('link', 13), 'Copy link'),
          el('button', {
            class: 'btn btn-secondary btn-sm',
            disabled: !offerSignal,
            onClick: async () => {
              if (!offerSignal) return;
              await copyText(offerSignal.token);
              onToast('Invite code copied', 'ok');
            },
          }, icon('copy', 13), 'Copy code'),
          navigator.share ? el('button', {
            class: 'btn btn-secondary btn-sm',
            disabled: !offerSignal,
            onClick: () => {
              if (!offerSignal) return;
              navigator.share({ title: `Join ${settings.deviceName} on Fero`, url: buildJoinUrl(offerSignal.token) }).catch(() => {});
            },
          }, icon('share', 13), 'Share') : null,
          el('button', {
            class: 'btn btn-ghost btn-sm',
            disabled: !offerSignal,
            onClick: () => {
              if (!offerSignal) return;
              const blob = new Blob([JSON.stringify({ app: 'Fero', type: 'offer', token: offerSignal.token })], { type: 'application/json' });
              downloadBlob(blob, 'invite.fero');
            },
          }, '.fero')
        )
      )
    );

    contentEl.appendChild(
      el('div', { class: 'step-card' },
        el('div', { class: 'step-heading' },
          el('span', { class: 'step-num' }, '2'),
          'Finish by scanning or pasting their reply'
        ),
        camBox,
        el('div', { class: 'row-inline', style: { flexWrap: 'nowrap' } },
          replyIn,
          el('button', {
            class: 'btn btn-primary btn-sm',
            onClick: () => applyReply(replyIn.value),
          }, 'Connect')
        ),
        el('div', { class: 'row-inline' },
          el('button', {
            class: 'btn btn-secondary btn-sm',
            onClick: () => startCamera(camBox, (val) => { replyIn.value = val; applyReply(val); }),
          }, icon('camera', 13), 'Scan reply QR'),
          el('button', {
            class: 'btn btn-ghost btn-sm',
            onClick: () => pickSignalFile((txt) => { replyIn.value = txt; applyReply(txt); }),
          }, 'Open .fero file')
        )
      )
    );
  }

  function renderJoinView() {
    clearEl(contentEl);
    const camBox = el('div', { class: 'camera-scan-box hidden' });
    const pasteBox = el('textarea', {
      class: 'textarea',
      placeholder: 'Paste the invite link or code from the other device…',
    });

    pasteBox.addEventListener('paste', () => {
      setTimeout(() => { if (pasteBox.value.trim()) handleSmartPaste(pasteBox.value); }, 30);
    });

    contentEl.appendChild(
      el('div', { class: 'row-between' },
        el('button', {
          class: 'btn btn-ghost btn-sm',
          onClick: () => { stopCamera(); view = 'home'; setStatus('', 'info'); renderHomeView(); },
        }, icon('pull', 13), 'Back'),
        el('span', { class: 'badge' }, 'Join a device')
      )
    );

    contentEl.appendChild(
      el('div', { class: 'step-card' },
        camBox,
        el('div', { class: 'row-inline' },
          el('button', {
            class: 'btn btn-primary',
            onClick: () => startCamera(camBox, (val) => handleSmartPaste(val)),
          }, icon('camera', 15), 'Scan QR code'),
          el('button', {
            class: 'btn btn-secondary',
            onClick: () => pickSignalFile((txt) => handleSmartPaste(txt)),
          }, 'Open .fero file')
        ),
        pasteBox,
        el('div', { class: 'row-inline', style: { justifyContent: 'flex-end' } },
          el('button', {
            class: 'btn btn-primary btn-sm',
            onClick: () => handleSmartPaste(pasteBox.value),
          }, 'Continue')
        )
      )
    );
  }

  function renderReplyView() {
    clearEl(contentEl);
    const qrBox = el('div', { class: 'qr-box qr-box-lg' });
    renderQrInto(qrBox, answerSignal?.token || '', 'Generating reply QR…');

    contentEl.appendChild(
      el('div', { class: 'row-between' },
        el('button', {
          class: 'btn btn-ghost btn-sm',
          onClick: () => { view = 'home'; setStatus('', 'info'); renderHomeView(); },
        }, icon('pull', 13), 'Start over'),
        el('span', { class: 'badge ok' }, 'Step 2 of 2 · Send reply back')
      )
    );

    contentEl.appendChild(
      el('div', { class: 'qr-center-stack' },
        el('p', { class: 'hint', style: { margin: 0, textAlign: 'center', fontSize: 'var(--text-sm)' } },
          `Show this QR or send the reply code back to ${replyPeerName || 'the host device'} to finish connecting.`
        ),
        qrBox,
        el('div', { class: 'row-inline', style: { justifyContent: 'center' } },
          el('button', {
            class: 'btn btn-primary btn-sm',
            disabled: !answerSignal,
            onClick: async () => {
              if (!answerSignal) return;
              await copyText(answerSignal.token);
              onToast('Reply code copied', 'ok');
            },
          }, icon('copy', 13), 'Copy reply'),
          navigator.share ? el('button', {
            class: 'btn btn-secondary btn-sm',
            disabled: !answerSignal,
            onClick: () => {
              if (!answerSignal) return;
              navigator.share({ title: `${settings.deviceName} Fero Reply`, text: answerSignal.token }).catch(() => {});
            },
          }, icon('share', 13), 'Share') : null,
          el('button', {
            class: 'btn btn-ghost btn-sm',
            disabled: !answerSignal,
            onClick: () => {
              if (!answerSignal) return;
              const blob = new Blob([JSON.stringify({ app: 'Fero', type: 'answer', token: answerSignal.token })], { type: 'application/json' });
              downloadBlob(blob, 'reply.fero');
            },
          }, '.fero')
        )
      )
    );
  }

  const unsubDisc = peerManager.on('discovery', () => {
    if (view === 'home') renderHomeView();
  });

  const unsubLan = peerManager.on('lan-status', (st) => {
    updateBadge(Boolean(st?.active));
    if (view === 'home') renderHomeView();
  });

  const unsubPeers = peerManager.on('peers', () => {
    renderDisconnectFooter();
    if (view === 'home') renderHomeView();
  });

  const unsubState = peerManager.on('state', (ev) => {
    if (ev.state === 'connected') {
      setStatus(`Connected to ${ev.peerName || 'peer'}!`, 'ok');
      setTimeout(() => { if (document.body.contains(backdrop)) close(); }, 650);
    } else if (ev.state === 'error' && ev.error) {
      setStatus('Could not reach that device. Make sure both devices are on the same Wi-Fi network.', 'warn');
    }
  });

  const footerEl = el('div', { class: 'modal-footer' },
    el('button', { class: 'btn btn-ghost btn-sm', onClick: close }, 'Close')
  );

  const backdrop = el('div', {
    class: 'modal-backdrop',
    onClick: (ev) => { if (ev.target === backdrop) close(); },
  },
    el('div', { class: 'modal-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Connect devices' },
      el('div', { class: 'modal-header' },
        el('h2', { class: 'modal-title' }, 'Connect'),
        el('button', { class: 'btn-icon', 'aria-label': 'Close connect dialog', onClick: close }, icon('x', 18))
      ),
      el('div', { class: 'modal-body' },
        identityRow,
        statusLine,
        contentEl
      ),
      footerEl
    )
  );

  document.body.appendChild(backdrop);

  if (prefillOffer) {
    acceptInviteAndShowReply(prefillOffer);
  } else {
    renderHomeView();
  }
}
