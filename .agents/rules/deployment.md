# ⚠️ REGLA SUPREMA DE DESPLIEGUE (DEPLOYMENT RULES)

> **ATENCIÓN A TODA INTELIGENCIA ARTIFICIAL (IA) Y DESARROLLADOR:**
> 
> ⛔ **ESTÁ ESTRICTAMENTE PROHIBIDO REALIZAR BUILDS LOCALMENTE EN ESTE SERVIDOR/VPS.**
> - NUNCA ejecutes `npm run build`, `npm run build:*` o `tsc` (sin `--noEmit`).
> - La generación y compilación de binarios en local (`dist/`) está deshabilitada por diseño y política de arquitectura.
> - Si necesitas validar la sintaxis o tipado de TypeScript, el ÚNICO comando permitido es:
>   ```bash
>   npx tsc --noEmit
>   ```
> 
> 🚀 **TODO EL DESPLIEGUE SE HACE EXCLUSIVAMENTE A TRAVÉS DEL WORKFLOW DE GITHUB ACTIONS:**
> - El archivo de pipeline está ubicado en `.github/workflows/deploy.yml`.
> - Cualquier cambio en el código debe ser confirmado (`git commit`) y empujado (`git push origin main`).
> - El runner de GitHub Actions compilará el proyecto en sus propios entornos limpios, transferirá los artefactos compilados por SSH y reiniciará los procesos PM2 correspondientes en el servidor.
