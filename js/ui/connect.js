/* Fero Connect / Pair Modal — Same-Device Tabs, Serverless WebRTC QR/Code, & Offline ZIP */
import { el, clearEl, copyText, downloadBlob, formatBytes } from '../utils.js';
import { createQrSvgElement } from '../qr.js';
import { buildJoinUrl } from '../codec.js';
import { icon } from './icons.js';

export function openConnectModal({
  transport,
  initialTab = 'direct',
  prefillOffer = '',
  getSettings,
  onUpdateStunToggle,
  onExportVaultZip,
  onToast,
}) {
  let activeTab = prefillOffer ? 'direct' : initialTab;
  let directRole = prefillOffer ? 'join' : 'host'; // 'host' | 'join'
  let offerSignal = null;
  let answerSignal = null;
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
    unsubState();
    backdrop.remove();
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (ev) => {
    if (ev.key === 'Escape') close();
  };
  document.addEventListener('keydown', onKey);

  const tabContent = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } });
  const segSame = el('button', { onClick: () => switchTab('same') }, icon('laptop', 14), 'Same Device');
  const segDirect = el('button', { onClick: () => switchTab('direct') }, icon('qr', 14), 'Direct QR / Code');
  const segPkg = el('button', { onClick: () => switchTab('package') }, icon('archive', 14), 'Offline ZIP');

  const switchTab = (tab) => {
    stopCamera();
    activeTab = tab;
    segSame.classList.toggle('active', tab === 'same');
    segDirect.classList.toggle('active', tab === 'direct');
    segPkg.classList.toggle('active', tab === 'package');
    renderTab();
  };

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

  function renderSameTab() {
    clearEl(tabContent);
    const peers = transport.getDiscoveredPeers();
    const listWrap = el('div', { class: 'peer-list' });

    if (peers.length === 0) {
      listWrap.appendChild(
        el('div', { class: 'callout' },
          icon('info', 15),
          el('div', null,
            'No other Fero tabs detected yet. Open Fero in a second browser tab or window on this device to link instantly with zero network required.'
          )
        )
      );
    } else {
      for (const p of peers) {
        const isCurrent = transport.isOpen && transport.mode === 'broadcast' && transport.remotePeerId === p.id;
        listWrap.appendChild(
          el('div', { class: 'peer-item' },
            el('div', { class: 'peer-item-info' },
              el('span', { class: 'peer-item-name' }, p.name),
              el('span', { class: 'peer-item-meta mono' }, `Tab ID: ${p.id.slice(-8)} · BroadcastChannel`)
            ),
            isCurrent
              ? el('span', { class: 'badge ok' }, 'Connected')
              : el('button', {
                  class: 'btn btn-primary btn-sm',
                  onClick: () => {
                    try {
                      transport.connectBroadcastPeer(p.id, p.name);
                      setStatus(`Linking with "${p.name}"…`, 'info');
                    } catch (err) {
                      setStatus(err.message, 'warn');
                    }
                  },
                }, icon('link', 13), 'Connect')
          )
        );
      }
    }

    tabContent.appendChild(listWrap);
    tabContent.appendChild(
      el('div', { class: 'row-inline', style: { justifyContent: 'space-between' } },
        el('button', {
          class: 'btn btn-secondary btn-sm',
          onClick: () => window.open(window.location.href.split('#')[0], '_blank', 'noopener'),
        }, icon('plus', 13), 'Open New Tab'),
        transport.isOpen ? el('button', {
          class: 'btn btn-danger-soft btn-sm',
          onClick: () => { transport.disconnect(true); setStatus('Disconnected.', 'info'); renderTab(); },
        }, icon('unlink', 13), 'Disconnect') : null
      )
    );
  }

  function renderQrSlot(container, token) {
    clearEl(container);
    if (!token) {
      container.appendChild(el('div', { class: 'qr-box-placeholder' }, 'Code will appear here'));
      return null;
    }
    const qr = createQrSvgElement(token, 2);
    if (!qr) {
      container.appendChild(el('div', { class: 'qr-box-placeholder' }, 'Payload exceeds QR capacity (>2.9 KB). Use Copy Code or .fero file instead.'));
      return null;
    }
    container.appendChild(qr.svg);
    return qr;
  }

  async function startCameraScanner(onResult, containerEl) {
    stopCamera();
    if (!navigator.mediaDevices?.getUserMedia) {
      setStatus('Camera access unavailable in this browser/context (requires HTTPS). Paste the code or import a .fero file.', 'warn');
      return;
    }
    if (typeof window.BarcodeDetector === 'undefined') {
      setStatus('Built-in QR camera decoding (BarcodeDetector) is not supported on this browser. Paste the code, open the link, or import a .fero file.', 'warn');
      return;
    }
    try {
      const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
      cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      const video = el('video', { autoplay: true, muted: true, playsinline: true });
      video.srcObject = cameraStream;
      await video.play();
      clearEl(containerEl);
      containerEl.classList.remove('hidden');
      containerEl.appendChild(video);

      const scan = async () => {
        if (!cameraStream) return;
        try {
          const codes = await detector.detect(video);
          if (codes.length > 0 && codes[0].rawValue) {
            stopCamera();
            containerEl.classList.add('hidden');
            clearEl(containerEl);
            onResult(codes[0].rawValue);
            return;
          }
        } catch { /* keep scanning */ }
        scanRaf = requestAnimationFrame(scan);
      };
      scanRaf = requestAnimationFrame(scan);
    } catch (err) {
      stopCamera();
      setStatus(`Camera error: ${err.message || err}`, 'warn');
    }
  }

  function renderDirectTab() {
    clearEl(tabContent);
    const settings = getSettings();

    const roleSeg = el('div', { class: 'segmented' },
      el('button', {
        class: directRole === 'host' ? 'active' : '',
        onClick: () => { stopCamera(); directRole = 'host'; renderDirectTab(); },
      }, '1. Create Invite (Host)'),
      el('button', {
        class: directRole === 'join' ? 'active' : '',
        onClick: () => { stopCamera(); directRole = 'join'; renderDirectTab(); },
      }, '2. Join with Invite')
    );
    tabContent.appendChild(roleSeg);

    const stunChecked = Boolean(settings.usePublicStun);
    tabContent.appendChild(
      el('div', { class: 'switch-row', style: { padding: '4px 0', borderBottom: 'none' } },
        el('div', { class: 'switch-info' },
          el('span', { class: 'switch-title', style: { fontSize: 'var(--text-xs)' } }, 'Use public STUN for cross-network pairing'),
          el('span', { class: 'switch-desc' }, 'Off = 100% offline LAN/hotspot only. Files never touch any server either way.')
        ),
        el('label', { class: 'switch' },
          el('input', {
            type: 'checkbox',
            checked: stunChecked,
            onChange: (ev) => onUpdateStunToggle(ev.target.checked),
          }),
          el('span', { class: 'switch-track' })
        )
      )
    );

    const fileInputHelper = (onText) => {
      const inp = el('input', { type: 'file', accept: '.fero,.json,.txt', class: 'hidden' });
      inp.onchange = async () => {
        const f = inp.files?.[0];
        if (!f) return;
        const txt = await f.text();
        onText(txt);
      };
      document.body.appendChild(inp);
      inp.click();
      setTimeout(() => inp.remove(), 30000);
    };

    const camBox = el('div', { class: 'camera-scan-box hidden' });

    if (directRole === 'host') {
      const qrBox = el('div', { class: 'qr-box' });
      const qrMetaInfo = el('p', { class: 'hint' }, 'Generate a one-time WebRTC invite code (no backend needed).');
      const offerOut = el('textarea', {
        class: 'textarea',
        readonly: true,
        placeholder: 'Invite token will appear here…',
        value: offerSignal?.token || '',
      });
      const replyIn = el('textarea', {
        class: 'textarea',
        placeholder: 'Paste the Reply code from the other device…',
      });

      const genBtn = el('button', {
        class: 'btn btn-primary btn-sm',
        onClick: async () => {
          genBtn.disabled = true;
          genBtn.textContent = 'Gathering ICE…';
          setStatus('Collecting direct WebRTC network addresses…', 'info');
          try {
            offerSignal = await transport.createOfferInvite();
            offerOut.value = offerSignal.token;
            const qr = renderQrSlot(qrBox, offerSignal.token);
            const candLabel = `${offerSignal.candidates.length} ${offerSignal.candidates.length === 1 ? 'candidate' : 'candidates'}`;
            qrMetaInfo.textContent = `Ready (${offerSignal.encodedLength} chars, ${candLabel}${qr ? `, QR v${qr.version}` : ''}). Share this with the other device.`;
            setStatus('Invite ready! Scan or copy it to the other device, then paste its Reply below.', 'ok');
          } catch (err) {
            setStatus(err.message || 'Failed to create invite.', 'warn');
          } finally {
            genBtn.disabled = false;
            genBtn.textContent = offerSignal ? 'Regenerate Invite' : 'Create Invite';
          }
        },
      }, offerSignal ? 'Regenerate Invite' : 'Create Invite');

      if (offerSignal) {
        const qr = renderQrSlot(qrBox, offerSignal.token);
        qrMetaInfo.textContent = `Ready (${offerSignal.encodedLength} chars, ${offerSignal.candidates.length} candidates${qr ? `, QR v${qr.version}` : ''}).`;
      } else {
        renderQrSlot(qrBox, '');
      }

      const applyReply = async (rawText) => {
        try {
          setStatus('Establishing direct P2P channel…', 'info');
          await transport.applyAnswer(rawText);
          setStatus('Reply applied — completing peer handshake…', 'info');
        } catch (err) {
          setStatus(err.message || 'Invalid reply code.', 'warn');
        }
      };

      tabContent.appendChild(
        el('div', { class: 'step-card' },
          el('div', { class: 'step-heading' }, el('span', { class: 'step-num' }, '1'), 'Share this Invite with the other device'),
          el('div', { class: 'qr-layout' },
            qrBox,
            el('div', { class: 'qr-meta' },
              qrMetaInfo,
              offerOut,
              el('div', { class: 'row-inline' },
                genBtn,
                el('button', {
                  class: 'btn btn-secondary btn-sm',
                  onClick: async () => {
                    if (!offerSignal) return;
                    await copyText(offerSignal.token);
                    onToast('Invite code copied', 'ok');
                  },
                }, icon('copy', 13), 'Copy Code'),
                el('button', {
                  class: 'btn btn-secondary btn-sm',
                  onClick: async () => {
                    if (!offerSignal) return;
                    const url = buildJoinUrl(offerSignal.token);
                    await copyText(url);
                    onToast('Join link copied (#hash stays local)', 'ok');
                  },
                }, 'Copy Link'),
                el('button', {
                  class: 'btn btn-ghost btn-sm',
                  onClick: () => {
                    if (!offerSignal) return;
                    const blob = new Blob([JSON.stringify({ app: 'Fero', type: 'offer', token: offerSignal.token })], { type: 'application/json' });
                    downloadBlob(blob, 'invite.fero');
                  },
                }, icon('download', 13), '.fero'),
                navigator.share ? el('button', {
                  class: 'btn btn-ghost btn-sm',
                  onClick: () => {
                    if (!offerSignal) return;
                    navigator.share({ title: 'Fero Invite', text: offerSignal.token }).catch(() => {});
                  },
                }, icon('share', 13), 'Share') : null
              )
            )
          )
        )
      );

      tabContent.appendChild(
        el('div', { class: 'step-card' },
          el('div', { class: 'step-heading' }, el('span', { class: 'step-num' }, '2'), 'Paste or scan the Reply code'),
          replyIn,
          camBox,
          el('div', { class: 'row-inline' },
            el('button', {
              class: 'btn btn-primary btn-sm',
              onClick: () => applyReply(replyIn.value),
            }, icon('link', 13), 'Connect Peer'),
            el('button', {
              class: 'btn btn-secondary btn-sm',
              onClick: () => startCameraScanner((val) => { replyIn.value = val; applyReply(val); }, camBox),
            }, icon('camera', 13), 'Scan QR'),
            el('button', {
              class: 'btn btn-ghost btn-sm',
              onClick: () => fileInputHelper((txt) => { replyIn.value = txt; applyReply(txt); }),
            }, 'Import .fero')
          )
        )
      );
      return;
    }

    // JOINER ROLE
    const inviteIn = el('textarea', {
      class: 'textarea',
      placeholder: 'Paste the Host Invite code or #join= link here…',
      value: prefillOffer || '',
    });
    const qrBox = el('div', { class: 'qr-box' });
    const replyOut = el('textarea', {
      class: 'textarea',
      readonly: true,
      placeholder: 'Your Reply code will appear here…',
      value: answerSignal?.token || '',
    });
    renderQrSlot(qrBox, answerSignal?.token || '');

    const acceptBtn = el('button', {
      class: 'btn btn-primary btn-sm',
      onClick: async () => {
        const val = inviteIn.value.trim();
        if (!val) { setStatus('Paste the Host Invite code first.', 'warn'); return; }
        acceptBtn.disabled = true;
        acceptBtn.textContent = 'Generating Reply…';
        setStatus('Reading Invite and gathering network candidates…', 'info');
        try {
          answerSignal = await transport.acceptOfferAndCreateAnswer(val);
          replyOut.value = answerSignal.token;
          renderQrSlot(qrBox, answerSignal.token);
          setStatus(`Reply ready for "${answerSignal.peerName}". Send this back to the Host to finish connecting.`, 'ok');
        } catch (err) {
          setStatus(err.message || 'Invalid Invite code.', 'warn');
        } finally {
          acceptBtn.disabled = false;
          acceptBtn.textContent = 'Accept & Generate Reply';
        }
      },
    }, 'Accept & Generate Reply');

    tabContent.appendChild(
      el('div', { class: 'step-card' },
        el('div', { class: 'step-heading' }, el('span', { class: 'step-num' }, '1'), 'Enter the Host Invite code'),
        inviteIn,
        camBox,
        el('div', { class: 'row-inline' },
          acceptBtn,
          el('button', {
            class: 'btn btn-secondary btn-sm',
            onClick: () => startCameraScanner((val) => { inviteIn.value = val; }, camBox),
          }, icon('camera', 13), 'Scan QR'),
          el('button', {
            class: 'btn btn-ghost btn-sm',
            onClick: () => fileInputHelper((txt) => { inviteIn.value = txt; }),
          }, 'Import .fero')
        )
      )
    );

    tabContent.appendChild(
      el('div', { class: 'step-card' },
        el('div', { class: 'step-heading' }, el('span', { class: 'step-num' }, '2'), 'Send this Reply back to the Host'),
        el('div', { class: 'qr-layout' },
          qrBox,
          el('div', { class: 'qr-meta' },
            replyOut,
            el('div', { class: 'row-inline' },
              el('button', {
                class: 'btn btn-secondary btn-sm',
                onClick: async () => {
                  if (!answerSignal) return;
                  await copyText(answerSignal.token);
                  onToast('Reply code copied', 'ok');
                },
              }, icon('copy', 13), 'Copy Reply'),
              el('button', {
                class: 'btn btn-ghost btn-sm',
                onClick: () => {
                  if (!answerSignal) return;
                  const blob = new Blob([JSON.stringify({ app: 'Fero', type: 'answer', token: answerSignal.token })], { type: 'application/json' });
                  downloadBlob(blob, 'reply.fero');
                },
              }, icon('download', 13), '.fero'),
              navigator.share ? el('button', {
                class: 'btn btn-ghost btn-sm',
                onClick: () => {
                  if (!answerSignal) return;
                  navigator.share({ title: 'Fero Reply', text: answerSignal.token }).catch(() => {});
                },
              }, icon('share', 13), 'Share') : null
            )
          )
        )
      )
    );
  }

  function renderPackageTab() {
    clearEl(tabContent);
    tabContent.appendChild(
      el('div', { class: 'callout' },
        icon('archive', 16),
        el('div', null, 'Bundle your entire Vault as a single standard .zip archive (STORE mode — fast, zero CPU overhead). Move it via USB, AirDrop, Bluetooth, or messaging apps without pairing.')
      )
    );
    tabContent.appendChild(
      el('div', { class: 'row-inline' },
        el('button', {
          class: 'btn btn-primary',
          onClick: async () => {
            try {
              const info = await onExportVaultZip();
              if (info) setStatus(`Exported ${info.count} files (${formatBytes(info.bytes)}) to .zip`, 'ok');
            } catch (err) {
              setStatus(err.message || 'Export failed', 'warn');
            }
          },
        }, icon('download', 15), 'Export Vault as .zip')
      )
    );
  }

  function renderTab() {
    if (activeTab === 'same') renderSameTab();
    else if (activeTab === 'direct') renderDirectTab();
    else renderPackageTab();
  }

  const unsubDisc = transport.on('discovery', () => {
    if (activeTab === 'same') renderSameTab();
  });

  const unsubState = transport.on('state', (ev) => {
    if (ev.state === 'connected') {
      setStatus(`Connected to "${ev.peerName || 'Peer'}" via ${ev.mode === 'broadcast' ? 'Same-Device Tab Link' : 'Direct WebRTC P2P'}!`, 'ok');
      setTimeout(() => { if (document.body.contains(backdrop)) close(); }, 750);
    } else if (ev.state === 'error' && ev.error) {
      setStatus(ev.error, 'warn');
    }
  });

  const backdrop = el('div', {
    class: 'modal-backdrop',
    onClick: (ev) => { if (ev.target === backdrop) close(); },
  },
    el('div', { class: 'modal-dialog wide', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Connect a device' },
      el('div', { class: 'modal-header' },
        el('h2', { class: 'modal-title' }, 'Connect & Share'),
        el('button', { class: 'btn-icon', 'aria-label': 'Close connect dialog', onClick: close }, icon('x', 18))
      ),
      el('div', { class: 'modal-body' },
        el('div', { class: 'segmented' }, segSame, segDirect, segPkg),
        statusLine,
        tabContent
      ),
      el('div', { class: 'modal-footer' },
        transport.isOpen ? el('button', {
          class: 'btn btn-danger-soft btn-sm',
          style: { marginRight: 'auto' },
          onClick: () => { transport.disconnect(true); close(); },
        }, icon('unlink', 14), 'Disconnect') : null,
        el('button', { class: 'btn btn-ghost btn-sm', onClick: close }, 'Close')
      )
    )
  );

  document.body.appendChild(backdrop);
  switchTab(activeTab);
}
