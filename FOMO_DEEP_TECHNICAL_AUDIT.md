══════════════════════════════════════════════
FOMOSCAN / FOMO.FAMILY — TECHNICAL AUDIT
══════════════════════════════════════════════

## 1. RESUMEN EJECUTIVO
Esta investigación exhaustiva revela que **Fomo.family NO ofrece una API pública ni expone las wallets des-enmascaradas** de sus usuarios de forma directa. 

FomoScan no es un socio oficial con acceso privilegiado a la base de datos de Fomo.family. En su lugar, FomoScan ha desarrollado un mecanismo altamente ingenioso (y frágil) basado en **ingeniería inversa y automatización de interfaz (DOM scraping)** a través de su extensión de Chrome. La extensión fuerza silenciosamente a la web de Fomo.family a generar una transacción de envío ("Send") hacia el perfil objetivo, intercepta la respuesta del servidor que contiene la transacción cruda en Base64, y la decodifica para extraer la llave pública de Solana real del usuario. Esta información se sube luego a la base de datos de FomoScan.

## 2. FOMOSCAN API
- **Base URL:** `https://api-production-9541.up.railway.app` (Alias: `api.fomoscan.sh`)
- **Rol:** Actúa como una base de datos propia que almacena los mapeos `Username ↔ Wallet` descubiertos por los usuarios que tienen instalada la extensión.
- **Endpoints Clave:**
  - `GET /v1/identities/by-wallet/{chain}/{address}`
  - `POST /ingest/svm-proof` (Usado por la extensión para subir nuevos descubrimientos).
- **Authentication:** Requiere API Key `fsk_live_...` para los endpoints de lectura B2B.

## 3. FOMOSCAN CHROME EXTENSION
- **ID:** `kglmlphpicjdcdccldljnogaahjhjgee`
- **Archivos Clave:** `main-world.js` y `content.js`.
- **Mecanismo:** La extensión inyecta `main-world.js` en el contexto principal de la página `fomo.family`. Su objetivo es sobreescribir (monkey-patch) las funciones nativas `window.fetch` y `XMLHttpRequest`. Esto le permite "escuchar" e interceptar todo el tráfico entre el frontend de Fomo.family y su backend interno.

## 4. FOMO.FAMILY
- **API Real:** Utilizan una API interna no documentada en `https://prod-api.fomo.family`.
- **Seguridad:** No exponen la wallet directamente en el perfil del usuario por motivos de privacidad (la enmascaran).
- **Endpoints internos detectados (interceptados por la extensión):**
  - `GET /v2/users/userHandle/:handle` (Obtiene el ID interno del usuario).
  - `GET /v2/users/:id/balances`
  - `POST /transfers/v2/send` (El endpoint crítico que genera transacciones).

## 5. ALGORITMO DE RESOLUCIÓN (HANDLE → WALLET)
FomoScan utiliza un proceso de **Simulación de Transferencia (On-Demand Proof)**:

1. El usuario de la extensión visita un perfil en `fomo.family` (ej. `@Whale`).
2. La extensión obtiene el `externalId` del usuario interceptando las llamadas de carga del perfil.
3. El script `content.js` busca en el DOM el botón/input de **"Send"** (Enviar dinero) del perfil.
4. **LA MAGIA:** La extensión crea una capa invisible sobre el input (`coverSendBox`), inyecta el valor **"2"** programáticamente en la caja de monto a enviar.
5. Esto fuerza al React de Fomo.family a hacer un `POST /transfers/v2/send` a su backend para construir una transacción preliminar (preview).
6. El backend de Fomo.family responde con un JSON que incluye un `transferTransaction` en Base64 (la transacción cruda de Solana).
7. La extensión intercepta esta respuesta, extrae el Base64, limpia el input del DOM para que el usuario no note nada.
8. La extensión envía este Base64 a `POST /ingest/svm-proof` en la API de FomoScan.
9. El backend de FomoScan decodifica la transacción de Solana. Dado que es una transacción de envío de SOL/Tokens, la "Destination Address" (Dirección de Destino) embebida en la transacción **es la wallet real des-enmascarada del usuario**.

## 6. API ENDPOINTS DESCUBIERTOS

### Fomo.family (Internos)
- `GET https://prod-api.fomo.family/v2/users/userHandle/:handle`
- `POST https://prod-api.fomo.family/transfers/v2/send`
  - **Autenticación:** Requiere sesión activa del usuario (Cookies / Bearer token del frontend).
  - **Nivel de certeza:** CONFIRMADO (Código fuente de `main-world.js`).

### FomoScan (Ingesta)
- `POST /ingest/svm-proof`
  - **Body:** `{ externalId, transferTransaction, claimedWallet, userHandle }`
  - **Nivel de certeza:** CONFIRMADO (Código fuente de `content.js`).

## 7. QUÉ PODEMOS REPLICAR
**Podemos replicarlo, pero con un costo arquitectónico alto.**
- **Método A (No reproducible solo con datos públicos):** Para replicar el truco de la transacción falsa (`/transfers/v2/send`), se requiere una cuenta válida en Fomo.family con sesión iniciada y fondos (o al menos capacidad de generar previews de envío). 
- **Método B (Headless Scraper):** Podríamos crear un script en Puppeteer que inicie sesión en Fomo.family con una cuenta nuestra, visite los handles que queremos verificar, y llame a la API interna de Fomo.family usando las cookies de sesión para pedir un `transfer preview` de 1 USD y decodificar el payload.

## 8. RESPUESTAS A LAS PREGUNTAS FINALES

**P1: ¿Existe realmente una API pública de Fomo.family?**
**NO.** Tienen una API interna (`prod-api.fomo.family`) que requiere autenticación web (cookies/tokens de sesión). No existe API de desarrolladores documentada.

**P2: ¿FomoScan utiliza una API de Fomo.family?**
**SÍ.** Utiliza la API interna, pero **no tiene ningún tipo de acceso privilegiado ni backdoors**. Lo que hace es aprovechar el contexto autenticado y legítimo del navegador del usuario que instala la extensión. Intercepta localmente la respuesta de una petición legítima que el frontend hace con la sesión válida del usuario.

**P3: ¿Cuál es la API real de FomoScan?**
**Base URL:** `https://api-production-9541.up.railway.app`
Actúa como un agregador de las intercepciones que hacen sus usuarios.

**P4: ¿Cómo obtiene username → Solana wallet?**
Forzando a la UI de Fomo.family a generar un "Preview" de envío de dinero. El servidor de Fomo.family arma la transacción de Solana que contiene la wallet de destino (des-enmascarada) en Base64, y la extensión la intercepta antes de que se envíe.

**P5: ¿Podemos reproducirlo?**
**Reproducible con ingeniería inversa.** Tendríamos que mantener un bot automatizado (Puppeteer/Playwright) con una sesión iniciada permanentemente en Fomo.family, que genere solicitudes a `/transfers/v2/send` pasando el ID del trader que queremos descubrir.

**P6: ¿Qué datos podemos obtener directamente de Solana?**
TODO el historial financiero. Una vez descubrimos la wallet, Solana nos da balances, transacciones, PnL y tokens. No dependemos de Fomo para esto.

**P7: ¿Qué datos NO están en Solana y dependen de Fomo/FomoScan?**
Los nombres de usuario (Handles), métricas sociales (Followers), y el prestigio social de estar en la plataforma.

**P8: ¿Necesitamos realmente FomoScan para nuestro proyecto?**
**NO.** Nuestro sistema ya clasifica el Smart Money basándose en *On-Chain Performance* (Win Rate, ROI). Saber que la wallet "3xyz..." se llama "@CryptoGod" es información cosmética. Lo que importa es que "3xyz..." tiene 80% de win rate.

**P9: ¿Cuál sería la arquitectura recomendada para construir nuestro propio sistema?**
Mantener la arquitectura actual. PumpPortal detecta transacciones tempranas, nuestro motor local agrupa y evalúa el PnL creando "SmartWallets Anónimas". 
Si en el futuro deseamos desesperadamente los nombres de Fomo.family, podemos implementar un microservicio Node.js en Puppeteer (Fomo Scraper) que tome nuestra lista de SmartWallets y busque sus nombres, en lugar de depender de FomoScan. 

> [!CAUTION]
> Intentar replicar el scraping masivo a Fomo.family usando su API interna (`/transfers/v2/send`) conlleva un alto riesgo de baneo de IPs y cuentas, ya que requiere autenticación persistente y genera falsos "previews" transaccionales en sus servidores.
