// ==UserScript==
// @name         FOMO Correlation Agent (Fase 1)
// @namespace    http://tampermonkey.net/
// @version      1.0
// @description  Intercepts specific /swaps endpoints to feed the Identity Correlation Engine.
// @author       FOMO Identity Correlation Engine
// @match        https://fomo.family/*
// @grant        GM_xmlhttpRequest
// @connect      localhost
// @run-at       document-start
// ==/UserScript==

(function() {
    'use strict';

    const LOCAL_API = 'http://localhost:3005/api/fomo/trade-event';

    function sendToLocal(fomoHandle, payload) {
        GM_xmlhttpRequest({
            method: 'POST',
            url: LOCAL_API,
            headers: { 'Content-Type': 'application/json' },
            data: JSON.stringify({
                fomoHandle: fomoHandle,
                data: payload
            }),
            onload: function(res) {
                // console.log('[FOMO_CORRELATION] Event sent successfully');
            },
            onerror: function(err) {
                console.error('[FOMO_CORRELATION] Error sending event:', err);
            }
        });
    }

    function processResponse(url, text) {
        try {
            // Only process /swaps requests
            if (!url.includes('/swaps')) return;

            const data = JSON.parse(text);
            if (data && data.success && data.responseObject && data.responseObject.swaps) {
                // Resolve the handle STRICTLY from the profile URL. If we are not
                // on a /profile/{handle} page we have NO identity for these swaps,
                // so we discard them — never send a placeholder like 'unknown'.
                const match = window.location.pathname.match(/\/profile\/([^\/]+)/);
                if (!match || !match[1]) {
                    console.log('[FOMO_CORRELATION] Skipping swaps: no /profile/{handle} context.');
                    return;
                }
                const fomoHandle = match[1];

                console.log(`[FOMO_CORRELATION] Captured ${data.responseObject.swaps.length} swaps for ${fomoHandle}`);
                sendToLocal(fomoHandle, data);
            }
        } catch (e) {
            // Ignore parse errors or non-json
        }
    }

    // Captures relay-swap EXECUTION authorizations (/swaps/v2/authorize and
    // /swaps/usdc). These carry `relaySwapId`, which is the only link between a
    // FOMO swap and the relay → on-chain executor (the swap FEED hides the tx
    // signature). Forwarded to the local API for forensic storage.
    function captureAuthorize(url, body) {
        try {
            if (!url || (!url.includes('/swaps/v2/authorize') && !url.includes('/swaps/usdc'))) return;
            let parsed = body;
            if (typeof body === 'string') { try { parsed = JSON.parse(body); } catch (e) { parsed = null; } }
            if (!parsed || typeof parsed !== 'object') return;

            const match = window.location.pathname.match(/\/profile\/([^\/]+)/);
            const handle = match ? match[1] : null;
            const payload = {
                type: 'authorize',
                endpoint: url.includes('/usdc') ? '/swaps/usdc' : '/swaps/v2/authorize',
                handle,
                relaySwapId: parsed.relaySwapId || parsed.relayId || null,
                signatureChainId: parsed.signatureChainId || null,
                provider: parsed.provider || null,
                capturedAt: new Date().toISOString(),
            };
            if (!payload.relaySwapId) return;

            GM_xmlhttpRequest({
                method: 'POST',
                url: 'http://localhost:3005/api/fomo/authorize-event',
                headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify(payload),
                onload: function() {},
                onerror: function() {}
            });
            console.log('[FOMO_CORRELATION] authorize captured: relaySwapId=' + payload.relaySwapId);
        } catch (e) {}
    }

    // --- INTERCEPT FETCH ---
    const originalFetch = window.fetch;
    window.fetch = async function(...args) {
        const url = typeof args[0] === 'string' ? args[0] : args[0]?.url;
        
        try {
            // Capture relay authorization request bodies (POST /swaps/v2/authorize).
            captureAuthorize(url, args[1]?.body);

            const response = await originalFetch.apply(this, args);
            const clone = response.clone();
            
            clone.text().then(text => {
                processResponse(url, text);
            }).catch(e => {});
            
            return response;
        } catch (error) {
            throw error;
        }
    };

    // --- INTERCEPT XHR ---
    const originalXhrOpen = window.XMLHttpRequest.prototype.open;
    const originalXhrSend = window.XMLHttpRequest.prototype.send;
    window.XMLHttpRequest.prototype.open = function(method, url, async, user, password) {
        this._url = url;
        return originalXhrOpen.apply(this, arguments);
    };
    window.XMLHttpRequest.prototype.send = function(data) {
        captureAuthorize(this._url, data);
        this.addEventListener('load', function() {
            processResponse(this._url, this.responseText);
        });
        return originalXhrSend.apply(this, arguments);
    };

    console.log('[FOMO_CORRELATION] Agent Script injected and waiting for /swaps.');
})();
