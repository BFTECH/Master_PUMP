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

    // --- INTERCEPT FETCH ---
    const originalFetch = window.fetch;
    window.fetch = async function(...args) {
        const url = typeof args[0] === 'string' ? args[0] : args[0]?.url;
        
        try {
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
        this.addEventListener('load', function() {
            processResponse(this._url, this.responseText);
        });
        return originalXhrSend.apply(this, arguments);
    };

    console.log('[FOMO_CORRELATION] Agent Script injected and waiting for /swaps.');
})();
