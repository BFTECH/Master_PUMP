// ==UserScript==
// @name         FOMO Network Discovery (Fase 0.5)
// @namespace    http://tampermonkey.net/
// @version      0.1
// @description  Intercepts fetch and WebSocket traffic on fomo.family to discover raw trade event payloads.
// @author       FOMO Identity Correlation Engine
// @match        https://fomo.family/*
// @grant        GM_xmlhttpRequest
// @connect      localhost
// @run-at       document-start
// ==/UserScript==

(function() {
    'use strict';

    const LOCAL_API = 'http://localhost:3005/api/fomo/raw-event';

    function sendToLocal(endpoint, method, data, headers) {
        GM_xmlhttpRequest({
            method: 'POST',
            url: LOCAL_API,
            headers: { 'Content-Type': 'application/json' },
            data: JSON.stringify({
                endpoint: endpoint,
                method: method,
                data: data,
                headers: headers
            }),
            onload: function(res) {
                // console.log('[FOMO_DISCOVERY] Payload sent successfully');
            },
            onerror: function(err) {
                console.error('[FOMO_DISCOVERY] Error sending payload to local API:', err);
            }
        });
    }

    // --- INTERCEPT FETCH ---
    const originalFetch = window.fetch;
    window.fetch = async function(...args) {
        const url = typeof args[0] === 'string' ? args[0] : args[0]?.url;
        const method = (args[1]?.method || 'GET').toUpperCase();
        
        try {
            const response = await originalFetch.apply(this, args);
            const clone = response.clone();
            
            clone.text().then(text => {
                try {
                    // Only care about JSON responses
                    const data = JSON.parse(text);
                    
                    // Filter out obvious noise (static assets, purely UI things)
                    // If it contains anything that looks like a trade, user, or event, send it
                    const jsonStr = JSON.stringify(data).toLowerCase();
                    if (jsonStr.includes('trade') || jsonStr.includes('buy') || jsonStr.includes('sell') || jsonStr.includes('amount') || jsonStr.includes('wallet')) {
                        console.log(`[FOMO_DISCOVERY] Captured fetch to ${url}`);
                        sendToLocal(url, `FETCH_${method}`, data, {});
                    }
                } catch (e) {
                    // Not JSON, ignore
                }
            }).catch(e => {});
            
            return response;
        } catch (error) {
            throw error;
        }
    };

    // --- INTERCEPT WEBSOCKET ---
    const OriginalWebSocket = window.WebSocket;
    const ProxiedWebSocket = function(url, protocols) {
        const ws = new OriginalWebSocket(url, protocols);
        
        ws.addEventListener('message', function(event) {
            try {
                const data = JSON.parse(event.data);
                const jsonStr = JSON.stringify(data).toLowerCase();
                
                // Filter out ping/pong noise
                if (jsonStr.includes('trade') || jsonStr.includes('buy') || jsonStr.includes('sell') || jsonStr.includes('wallet') || jsonStr.includes('amount')) {
                    console.log(`[FOMO_DISCOVERY] Captured WS message from ${url}`);
                    sendToLocal(url, 'WEBSOCKET_RECEIVE', data, {});
                }
            } catch (e) {
                // Not JSON, ignore
            }
        });
        
        return ws;
    };
    ProxiedWebSocket.prototype = OriginalWebSocket.prototype;
    window.WebSocket = ProxiedWebSocket;

    console.log('[FOMO_DISCOVERY] Network Discovery Script injected.');
})();
