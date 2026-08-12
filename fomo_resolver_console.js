// =============================================================================
// FOMO RESOLVER — Console Script
// =============================================================================
// Pega esto en la consola (F12) de https://fomo.family/frankdegods
// Requisito: SSH tunnel activo → ssh -L 3005:localhost:3005 root@3.236.84.175
// =============================================================================

(function() {
    'use strict';

    const BACKEND_URL = 'http://localhost:3005';

    console.log('%c[FOMO_RESOLVER] %cScript activado. El botón verde aparecerá abajo a la derecha.',
        'color:#4CAF50;font-weight:bold', 'color:inherit');
    console.log('%c[FOMO_RESOLVER] %cAsegúrate de tener el SSH tunnel abierto: ssh -L 3005:localhost:3005 root@3.236.84.175',
        'color:#4CAF50;font-weight:bold', 'color:orange');

    const nativeFetch = window.fetch;

    window.fetch = async function(...args) {
        const response = await nativeFetch.apply(this, args);
        try {
            const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url ? args[0].url : '');
            if (url.includes('prod-api.fomo.family/v2/users/userHandle/')) {
                const clonedResponse = response.clone();
                clonedResponse.json().then(data => handleFomoPayload(url, data))
                    .catch(err => console.error('[FOMO_RESOLVER] JSON error:', err));
            }
        } catch (e) {
            console.error('[FOMO_RESOLVER] Intercept error:', e);
        }
        return response;
    };

    function handleFomoPayload(url, payload) {
        if (!payload?.user?.user?.wallets) return;
        const solanaWallet = payload.user.user.wallets.solana;
        if (!solanaWallet) return;
        const handle = url.split('/userHandle/')[1]?.split('?')[0];
        if (!handle) return;

        // Cross-check: URL handle vs payload handle
        const payloadHandle = payload.user?.user?.userHandle;
        if (payloadHandle && payloadHandle.toLowerCase() !== handle.toLowerCase()) {
            console.error(`[FOMO_RESOLVER] ⚠️ Mismatch! URL:${handle} vs Payload:${payloadHandle}`);
            return;
        }

        console.log(`%c[FOMO_RESOLVER] %c✅ @${handle} → ${solanaWallet.substring(0,12)}...`,
            'color:#4CAF50;font-weight:bold', 'color:inherit');

        nativeFetch(`${BACKEND_URL}/api/fomo/identity-resolution`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                handle, wallet: solanaWallet, source: 'FOMO_BROWSER',
                evidence: {
                    endpoint: url, field: 'payload.user.user.wallets.solana',
                    observedAt: new Date().toISOString()
                }
            })
        })
        .then(res => res.json())
        .then(result => {
            console.log('[FOMO_RESOLVER] Backend:', result.success ? '✅ saved' : '❌ ' + result.reason);
            if (result.success) fetchNextHandle();
        })
        .catch(err => console.error('[FOMO_RESOLVER] Backend error:', err));
    }

    function fetchNextHandle() {
        console.log('[FOMO_RESOLVER] 🔄 Pidiendo siguiente handle...');
        nativeFetch(`${BACKEND_URL}/api/fomo/identity-resolution/next`)
            .then(res => res.json())
            .then(data => {
                if (data.handle && data.profileUrl) {
                    console.log(`[FOMO_RESOLVER] ➡️ Navegando a @${data.handle}`);
                    setTimeout(() => { window.location.href = data.profileUrl; }, 1500);
                } else {
                    console.log('%c[FOMO_RESOLVER] 🎉 ¡TODOS LOS HANDLES RESUELTOS!',
                        'color:#4CAF50;font-weight:bold;font-size:16px');
                }
            })
            .catch(err => console.error('[FOMO_RESOLVER] Error:', err));
    }

    // Floating button
    const btn = document.createElement('button');
    btn.innerText = '▶ Start FOMO Resolver Loop';
    btn.style.cssText = 'position:fixed;bottom:20px;right:20px;z-index:999999;padding:12px 24px;' +
        'background:#4CAF50;color:white;border:none;border-radius:8px;cursor:pointer;' +
        'font-size:14px;font-weight:bold;box-shadow:0 4px 12px rgba(0,0,0,0.3);';
    btn.onmouseenter = () => btn.style.background = '#45a049';
    btn.onmouseleave = () => btn.style.background = '#4CAF50';
    btn.onclick = () => fetchNextHandle();
    document.body.appendChild(btn);

    console.log('[FOMO_RESOLVER] Botón verde listo. Haz clic para empezar.');
})();
