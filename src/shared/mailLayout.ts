// El envoltorio de los correos de EquiTime Chronometer, con el mismo diseño que eAuction 2.0 (`mailLayout.ts`), que a su
// vez se homologó con el rediseño del API actual (16-Ago-2026):
//
//  - una tarjeta blanca centrada sobre fondo gris claro, con la marca arriba y una línea fina debajo;
//  - un solo acento, el dorado de la 2.3.1 (`#DAA520`, el mismo de la app 2.5);
//  - maquetado con <table> y estilos en línea, porque Outlook ignora buena parte del CSS moderno.
//
// El logo en línea (`cid:`) queda pendiente: falta el archivo de la marca para correo. Mientras tanto, la marca va en texto.
// El contenido llega ya escapado: quien arma el cuerpo escapa lo que viene del usuario (`escapeHtml`).

export const MAIL_BRAND_GOLD = '#DAA520';

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

// Un dato destacado (el código o la clave temporal): grande, en una caja sobria, fácil de copiar.
export function mailHighlight(label: string, value: string): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:22px 0;">
  <tr><td align="center" style="background:#f7f5ef;border:1px solid #ebe5d3;border-radius:8px;padding:18px 16px;font-family:${FONT};">
    <div style="font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:#6b7280;margin:0 0 8px;">${label}</div>
    <div style="font-family:'SFMono-Regular',Menlo,Consolas,'Courier New',monospace;font-size:26px;font-weight:600;letter-spacing:.12em;
         color:#16181d;">${value}</div>
  </td></tr>
</table>`;
}

const FOOTER = {
  en: 'This is an automated message. Please do not reply to this email.',
  es: 'Este es un mensaje automático. Por favor, no respondas a este correo.',
} as const;

export function mailLayout(body: string, language: 'es' | 'en' = 'en'): string {
  return `<!DOCTYPE html>
<html lang="${language}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>EquiTime Chronometer</title>
<style>
  .eq-body h2 { font-size:19px; line-height:1.35; color:#16181d; margin:0 0 16px; font-weight:600; }
  .eq-body p  { font-size:15px; line-height:1.65; color:#41464f; margin:0 0 14px; }
  @media (max-width:620px) {
    .eq-card { width:100% !important; border-radius:0 !important; border-left:0 !important; border-right:0 !important; }
    .eq-pad  { padding-left:20px !important; padding-right:20px !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background:#f4f5f7;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f4f5f7;">
  <tr>
    <td align="center" style="padding:32px 12px;">
      <table role="presentation" class="eq-card" width="600" cellpadding="0" cellspacing="0" border="0"
             style="width:600px;max-width:600px;background:#ffffff;border:1px solid #e6e8ec;border-radius:10px;">
        <tr>
          <td class="eq-pad" align="center" style="padding:26px 32px 18px;font-family:${FONT};font-size:18px;font-weight:700;
              letter-spacing:.08em;color:${MAIL_BRAND_GOLD};">EQUITIME CHRONOMETER</td>
        </tr>
        <tr>
          <td class="eq-pad" style="padding:0 32px;">
            <div style="height:1px;background:#edeff2;font-size:0;line-height:0;">&nbsp;</div>
          </td>
        </tr>
        <tr>
          <td class="eq-body eq-pad" style="padding:26px 32px 34px;font-family:${FONT};font-size:15px;line-height:1.65;color:#41464f;">
            ${body}
          </td>
        </tr>
      </table>
      <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:600px;">
        <tr>
          <td align="center" style="padding:18px 24px 0;font-family:${FONT};font-size:12px;line-height:1.6;color:#8d939c;">
            EquiTime Chronometer · Gelfenstein Farm<br>
            ${FOOTER[language]}
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;
}
