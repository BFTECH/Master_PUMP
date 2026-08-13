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
                let isJson = false;
                let data = null;
                try {
                    data = JSON.parse(text);
                    isJson = true;
                    console.log(`[FOMO_DISCOVERY] FETCH JSON ${method} ${url} ->`, data);
                } catch (e) {
                    console.log(`[FOMO_DISCOVERY] FETCH TEXT ${method} ${url} ->`, text.substring(0, 300) + '...');
                }
                
                const searchStr = isJson ? JSON.stringify(data).toLowerCase() : text.toLowerCase();
                if (searchStr.includes('trade') || searchStr.includes('buy') || searchStr.includes('sell') || searchStr.includes('amount') || searchStr.includes('wallet')) {
                    sendToLocal(url, `FETCH_${method}`, isJson ? data : { rawText: text }, {});
                }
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
        this._method = method;
        return originalXhrOpen.apply(this, arguments);
    };
    window.XMLHttpRequest.prototype.send = function(data) {
        this.addEventListener('load', function() {
            try {
                const text = this.responseText;
                let isJson = false;
                let responseData = null;
                try {
                    responseData = JSON.parse(text);
                    isJson = true;
                    console.log(`[FOMO_DISCOVERY] XHR JSON ${this._method} ${this._url} ->`, responseData);
                } catch (e) {
                    console.log(`[FOMO_DISCOVERY] XHR TEXT ${this._method} ${this._url} ->`, text.substring(0, 300) + '...');
                }
                
                const searchStr = isJson ? JSON.stringify(responseData).toLowerCase() : text.toLowerCase();
                if (searchStr.includes('trade') || searchStr.includes('buy') || searchStr.includes('sell') || searchStr.includes('amount') || searchStr.includes('wallet')) {
                    sendToLocal(this._url, `XHR_${this._method}`, isJson ? responseData : { rawText: text }, {});
                }
            } catch (e) {}
        });
        return originalXhrSend.apply(this, arguments);
    };

    // --- INTERCEPT WEBSOCKET ---
    const OriginalWebSocket = window.WebSocket;
    const ProxiedWebSocket = function(url, protocols) {
        const ws = new OriginalWebSocket(url, protocols);
        
        ws.addEventListener('message', function(event) {
            try {
                const data = JSON.parse(event.data);
                console.log(`[FOMO_DISCOVERY] WS MESSAGE from ${url} ->`, data);
                
                const jsonStr = JSON.stringify(data).toLowerCase();
                if (jsonStr.includes('trade') || jsonStr.includes('buy') || jsonStr.includes('sell') || jsonStr.includes('wallet') || jsonStr.includes('amount')) {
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
