/**
 * Escape para texto interpolado en mensajes Telegram con `parse_mode: 'HTML'`.
 *
 * Telegram solo reconoce un subconjunto de HTML y rechaza el mensaje ENTERO
 * ("can't parse entities") si un `<`, `>` o `&` suelto aparece en el texto. Los
 * nombres/símbolos de token vienen de pump.fun / DexScreener y los handles del
 * feed, así que cualquier valor externo debe pasar por aquí antes de entrar en
 * una plantilla HTML — de lo contrario un token llamado `Cats & Dogs` o `<3`
 * hace que la alerta se pierda (y vuelva a perderse con cada buyer posterior).
 */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
