// ==UserScript==
// @name         FOMO Identity Resolver
// @namespace    http://tampermonkey.net/
// @version      1.1
// @description  Intercepts FOMO user API responses and sends the wallet to the backend
// @author       Master_PUMP
// @match        https://fomo.family/*
// @grant        none
// ==/UserScript==
//
// ── CONFIGURACIÓN DE CONEXIÓN ──────────────────────────────────────────────
// 
// El backend corre en AWS (3.236.84.175:3005). El puerto 3005 NO está
// expuesto públicamente por seguridad. Tienes 2 opciones para conectarte:
//
// OPCIÓN 1 — SSH Tunnel (recomendada):
//   Desde tu máquina local, ejecuta:
//     ssh -L 3005:localhost:3005 root@3.236.84.175
//   Luego deja localhost:3005 como está abajo.
//
// OPCIÓN 2 — Exponer puerto público:
//   En AWS Console → Security Group de la instancia → Añadir regla
//   inbound TCP 3005 desde tu IP. Luego cambia BACKEND_URL a:
//   'http://3.236.84.175:3005'
//
// ────────────────────────────────────────────────────────────────────────────

(function() {
    'use strict';

    const BACKEND_URL = 'http://localhost:3005';
    let currentHandle = null;
    
    // Extract handle from URL if present
    const pathSegments = window.location.pathname.split('/').filter(Boolean);
    if (pathSegments.length === 1 && pathSegments[0] !== 'explore' && pathSegments[0] !== 'feed') {
        currentHandle = pathSegments[0];
    }

    const nativeFetch = window.fetch;

    window.fetch = async function(...args) {
        const response = await nativeFetch.apply(this, args);
        
        try {
            const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url ? args[0].url : '');
            
            if (url.includes('prod-api.fomo.family/v2/users/userHandle/')) {
                const clonedResponse = response.clone();
                clonedResponse.json().then(data => {
                    handleFomoPayload(url, data);
                }).catch(err => console.error('[FOMO_RESOLVER] Error parsing JSON', err));
            }
        } catch (e) {
            console.error('[FOMO_RESOLVER] Intercept error', e);
        }
        
        return response;
    };

    function handleFomoPayload(url, payload) {
        if (!payload || !payload.user || !payload.user.user || !payload.user.user.wallets) return;
        
        const solanaWallet = payload.user.user.wallets.solana;
        if (!solanaWallet) return;
        
        const handle = url.split('/userHandle/')[1]?.split('?')[0];
        if (!handle) return;
        
        const payloadHandle = payload.user?.user?.userHandle;
        if (payloadHandle && payloadHandle.toLowerCase() !== handle.toLowerCase()) {
            console.error(`[FOMO_RESOLVER] Mismatch! URL handle: ${handle}, Payload handle: ${payloadHandle}`);
            return;
        }

        console.log(`[FOMO_RESOLVER] Found wallet for ${handle}: ${solanaWallet}`);

        // Send to backend
        nativeFetch(`${BACKEND_URL}/api/fomo/identity-resolution`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                handle: handle,
                wallet: solanaWallet,
                source: 'FOMO_BROWSER',
                evidence: {
                    endpoint: url,
                    field: 'payload.user.user.wallets.solana',
                    observedAt: new Date().toISOString()
                }
            })
        })
        .then(res => res.json())
        .then(result => {
            console.log('[FOMO_RESOLVER] Backend response:', result);
            if (result.success) {
                // Fetch next handle
                fetchNextHandle();
            }
        })
        .catch(err => console.error('[FOMO_RESOLVER] Backend error:', err));
    }

    function fetchNextHandle() {
        console.log('[FOMO_RESOLVER] Fetching next handle...');
        nativeFetch(`${BACKEND_URL}/api/fomo/identity-resolution/next`)
            .then(res => res.json())
            .then(data => {
                if (data.handle && data.profileUrl) {
                    console.log(`[FOMO_RESOLVER] Navigating to next handle: ${data.handle}`);
                    setTimeout(() => {
                        window.location.href = data.profileUrl;
                    }, 1000); // Small delay to avoid aggressive navigation limits
                } else {
                    console.log('[FOMO_RESOLVER] All handles resolved!');
                }
            })
            .catch(err => console.error('[FOMO_RESOLVER] Error fetching next handle:', err));
    }

    // Add a floating button to start the process
    window.addEventListener('load', () => {
        const btn = document.createElement('button');
        btn.innerText = 'Start FOMO Resolver Loop';
        btn.style.position = 'fixed';
        btn.style.bottom = '20px';
        btn.style.right = '20px';
        btn.style.zIndex = '999999';
        btn.style.padding = '10px 20px';
        btn.style.background = '#4CAF50';
        btn.style.color = 'white';
        btn.style.border = 'none';
        btn.style.borderRadius = '5px';
        btn.style.cursor = 'pointer';
        
        btn.onclick = () => {
            fetchNextHandle();
        };

        document.body.appendChild(btn);
    });

})();
