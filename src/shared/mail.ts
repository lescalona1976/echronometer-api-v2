import { createTransport, type Transporter } from 'nodemailer';
import type { Logger } from 'pino';
import type { Config } from '../core/config.js';
import { escapeHtml } from './html.js';
import { mailHighlight, mailLayout } from './mailLayout.js';

export const MAIL_LANGUAGES = ['es', 'en'] as const;
export type MailLanguage = (typeof MAIL_LANGUAGES)[number];

export type MailRecipient = { firstName: string; lastName: string; email: string };

type MailKind = 'verificationCode' | 'welcome' | 'passwordReset' | 'support';

// Los textos en los dos idiomas de la app. El nombre y los datos llegan ya escapados.
const VERIFICATION_CODE: Record<MailLanguage, { subject: string; highlight: string; body: (name: string, code: string, minutes: number) => string }> = {
  en: {
    subject: 'EquiTime Chronometer - Your verification code',
    highlight: 'Verification code',
    body: (name, code, minutes) => `<h2>Verify your email</h2>
<p>Dear ${name},</p>
<p>Enter this code in EquiTime Chronometer to verify your email:</p>
${code}
<p>It is valid for ${minutes} minutes. If you did not create an account, you can ignore this message.</p>`,
  },
  es: {
    subject: 'EquiTime Chronometer - Tu código de verificación',
    highlight: 'Código de verificación',
    body: (name, code, minutes) => `<h2>Verifica tu correo</h2>
<p>Hola, ${name}:</p>
<p>Escribe este código en EquiTime Chronometer para verificar tu correo:</p>
${code}
<p>Vale por ${minutes} minutos. Si no creaste una cuenta, puedes ignorar este mensaje.</p>`,
  },
};

const WELCOME: Record<MailLanguage, { subject: string; body: (name: string) => string }> = {
  en: {
    subject: 'Welcome to Equitime Chronometer',
    body: (name) => `<h2>Welcome to EquiTime Chronometer</h2>
<p>Dear ${name},</p>
<p>Your email is verified and your account is ready.</p>
<p>EquiTime Chronometer times your horses' workouts and keeps them safe on your phone and in the cloud.</p>
<p>We're excited to have you as part of our community.</p>`,
  },
  es: {
    subject: 'Te damos la bienvenida a Equitime Chronometer',
    body: (name) => `<h2>Te damos la bienvenida a EquiTime Chronometer</h2>
<p>Hola, ${name}:</p>
<p>Tu correo está verificado y tu cuenta está lista.</p>
<p>EquiTime Chronometer cronometra los trabajos de tus caballos y los guarda en tu teléfono y en la nube.</p>
<p>Nos alegra que formes parte de nuestra comunidad.</p>`,
  },
};

const PASSWORD_RESET: Record<MailLanguage, { subject: string; highlight: string; body: (name: string, password: string, ttlHours: number) => string }> = {
  en: {
    subject: 'EquiTime Chronometer - Reset your password',
    highlight: 'Temporary password',
    body: (name, password, ttlHours) => `<h2>Reset your password</h2>
<p>Dear ${name},</p>
<p>We received a request to reset the password of your EquiTime Chronometer account. Use this temporary password to sign in:</p>
${password}
<p>It is valid for ${ttlHours} hours. Once you sign in with it, it becomes your password.</p>
<p><strong>Your current password still works.</strong> If you did not request this, you can ignore this message.</p>`,
  },
  es: {
    subject: 'EquiTime Chronometer - Restablece tu clave',
    highlight: 'Clave temporal',
    body: (name, password, ttlHours) => `<h2>Restablece tu clave</h2>
<p>Hola, ${name}:</p>
<p>Recibimos una solicitud para restablecer la clave de tu cuenta de EquiTime Chronometer. Entra con esta clave temporal:</p>
${password}
<p>Vale por ${ttlHours} horas. Cuando entres con ella, pasa a ser tu clave.</p>
<p><strong>Tu clave actual sigue funcionando.</strong> Si no lo pediste tú, puedes ignorar este mensaje.</p>`,
  },
};

// Soporte (02-MAS, 3.6): el acuse al usuario con su mensaje, como `sendEmailSuggestions` del API actual. El equipo lo
// recibe en la copia oculta (`SUPPORT_BCC`).
const SUPPORT: Record<MailLanguage, { subject: (number: number) => string; body: (name: string, email: string, number: number, message: string) => string }> = {
  en: {
    subject: (number) => `EquiTime Chronometer - Support request No. ${number}`,
    body: (name, email, number, message) => `<h2>Support request No. ${number}</h2>
<p>Dear ${name},</p>
<p>${email}</p>
<p>Thank you for writing to us. We received your message and will answer you as soon as possible.</p>
<p><u>Message:</u></p>
<p><i>${message}</i></p>`,
  },
  es: {
    subject: (number) => `EquiTime Chronometer - Solicitud de soporte n.º ${number}`,
    body: (name, email, number, message) => `<h2>Solicitud de soporte n.º ${number}</h2>
<p>Hola, ${name}:</p>
<p>${email}</p>
<p>Gracias por escribirnos. Recibimos tu mensaje y te responderemos lo antes posible.</p>
<p><u>Mensaje:</u></p>
<p><i>${message}</i></p>`,
  },
};

type Message = { kind: MailKind; to: string; bcc?: string; subject: string; html: string; secret?: string };

// Nunca lanza: un correo que falla no puede dejar a medias una cuenta ya creada. Los envíos que el usuario espera
// (código, clave temporal) devuelven si salieron.
//
// Sin correo encendido (todo lo que no es producción) no sale nada hacia nadie: la base de copia tiene correos de
// clientes reales. Solo se anota qué se habría enviado y, fuera de producción, el código, para poder probar.
export class Mailer {
  private readonly transporter: Transporter | null;

  constructor(
    private readonly config: Config['mail'],
    private readonly logger: Logger,
    transporter?: Transporter,
  ) {
    this.transporter =
      transporter ??
      (config.enabled
        ? createTransport({
            host: config.host,
            port: config.port,
            secure: config.port === 465,
            auth: { user: config.user, pass: config.password },
          })
        : null);
  }

  sendVerificationCode(recipient: MailRecipient, code: string, minutes: number, language: MailLanguage = 'en'): Promise<boolean> {
    const text = VERIFICATION_CODE[language];
    const name = escapeHtml(`${recipient.firstName} ${recipient.lastName}`);
    return this.send({
      kind: 'verificationCode',
      to: recipient.email,
      subject: text.subject,
      html: mailLayout(text.body(name, mailHighlight(text.highlight, escapeHtml(code)), minutes), language),
      secret: code,
    });
  }

  async sendWelcome(recipient: MailRecipient, language: MailLanguage = 'en'): Promise<void> {
    const text = WELCOME[language];
    const name = escapeHtml(`${recipient.firstName} ${recipient.lastName}`);
    await this.send({
      kind: 'welcome',
      to: recipient.email,
      bcc: this.config.signupBcc || undefined,
      subject: text.subject,
      html: mailLayout(text.body(name), language),
    });
  }

  sendPasswordReset(recipient: MailRecipient, temporaryPassword: string, ttlHours: number, language: MailLanguage = 'en'): Promise<boolean> {
    const text = PASSWORD_RESET[language];
    const name = escapeHtml(`${recipient.firstName} ${recipient.lastName}`);
    return this.send({
      kind: 'passwordReset',
      to: recipient.email,
      subject: text.subject,
      html: mailLayout(text.body(name, mailHighlight(text.highlight, escapeHtml(temporaryPassword)), ttlHours), language),
      secret: temporaryPassword,
    });
  }

  // Devuelve si salió: el usuario espera la respuesta y la app le dice si falló.
  sendSupport(recipient: MailRecipient, message: string, requestNumber: number, language: MailLanguage = 'en'): Promise<boolean> {
    const text = SUPPORT[language];
    const name = escapeHtml(`${recipient.firstName} ${recipient.lastName}`.trim());
    const body = escapeHtml(message).replace(/\n/g, '<br>');
    return this.send({
      kind: 'support',
      to: recipient.email,
      bcc: this.config.supportBcc || undefined,
      subject: text.subject(requestNumber),
      html: mailLayout(text.body(name, escapeHtml(recipient.email), requestNumber, body), language),
    });
  }

  private async send(message: Message): Promise<boolean> {
    if (!this.transporter) {
      this.logger.info(
        {
          mail: message.kind,
          to: message.to,
          bcc: message.bcc ? 'configured' : undefined,
          ...(this.config.logCodes && message.secret ? { secret: message.secret } : {}),
        },
        'Mail disabled: not sent',
      );
      return true;
    }

    try {
      await this.transporter.sendMail({
        from: this.config.from,
        to: message.to,
        bcc: message.bcc,
        subject: message.subject,
        html: message.html,
      });
      return true;
    } catch (error) {
      this.logger.warn({ err: error, mail: message.kind }, 'Mail failed');
      return false;
    }
  }
}
