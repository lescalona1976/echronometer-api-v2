import { Writable } from 'node:stream';
import type { Transporter } from 'nodemailer';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { Mailer } from '../src/shared/mail.js';
import { testConfig } from './testConfig.js';

const recipient = { firstName: 'Ana', lastName: '<b>Test</b>', email: 'ana@example.invalid' };

function capture() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      lines.push(JSON.parse(String(chunk)) as Record<string, unknown>);
      done();
    },
  });
  return { lines, logger: pino({ level: 'info' }, stream) };
}

describe('Mailer', () => {
  it('sends nothing while mail is disabled, and logs the code outside production', async () => {
    const { lines, logger } = capture();
    const mailer = new Mailer(testConfig.mail, logger);

    expect(await mailer.sendVerificationCode(recipient, '123456', 15, 'es')).toBe(true);
    expect(lines[0]).toMatchObject({ mail: 'verificationCode', to: 'ana@example.invalid', secret: '123456', msg: 'Mail disabled: not sent' });
  });

  it('never logs the code when codes are not to be logged', async () => {
    const { lines, logger } = capture();
    const mailer = new Mailer({ ...testConfig.mail, logCodes: false }, logger);

    await mailer.sendPasswordReset(recipient, 'abcdef0123456789', 24);
    expect(lines[0]).not.toHaveProperty('secret');
  });

  it('sends through the transport, escapes names and copies the welcome to the configured list', async () => {
    const sent: Record<string, unknown>[] = [];
    const transporter = { sendMail: async (message: Record<string, unknown>) => void sent.push(message) } as unknown as Transporter;
    const mailer = new Mailer({ ...testConfig.mail, enabled: true, from: 'App <app@example.invalid>', signupBcc: 'admin@example.invalid' }, pino({ level: 'silent' }), transporter);

    await mailer.sendWelcome(recipient, 'en');
    await mailer.sendVerificationCode(recipient, '654321', 15);

    expect(sent[0]).toMatchObject({ to: 'ana@example.invalid', bcc: 'admin@example.invalid', subject: 'Welcome to Equitime Chronometer' });
    expect(String(sent[0]!.html)).toContain('&lt;b&gt;Test&lt;/b&gt;');
    expect(sent[1]!.bcc).toBeUndefined();
    expect(String(sent[1]!.html)).toContain('654321');
  });

  it('reports a failed send without throwing', async () => {
    const transporter = { sendMail: async () => { throw new Error('smtp down'); } } as unknown as Transporter;
    const mailer = new Mailer({ ...testConfig.mail, enabled: true }, pino({ level: 'silent' }), transporter);

    expect(await mailer.sendPasswordReset(recipient, 'abcdef0123456789', 24)).toBe(false);
    await expect(mailer.sendWelcome(recipient)).resolves.toBeUndefined();
  });

  it('sends the support message to the user with the support copy, escaped and with its request number', async () => {
    const sent: Record<string, unknown>[] = [];
    const transporter = { sendMail: async (message: Record<string, unknown>) => void sent.push(message) } as unknown as Transporter;
    const mailer = new Mailer(
      { ...testConfig.mail, enabled: true, signupBcc: 'admin@example.invalid', supportBcc: 'support@example.invalid' },
      pino({ level: 'silent' }),
      transporter,
    );

    expect(await mailer.sendSupport(recipient, '<script>x</script>\nline two', 1765206000, 'es')).toBe(true);

    expect(sent[0]).toMatchObject({
      to: 'ana@example.invalid',
      bcc: 'support@example.invalid',
      subject: 'EquiTime Chronometer - Solicitud de soporte n.º 1765206000',
    });
    const html = String(sent[0]!.html);
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;<br>line two');
    expect(html).not.toContain('<script>');
  });

  it('sends no support mail while mail is disabled', async () => {
    const { lines, logger } = capture();
    const mailer = new Mailer({ ...testConfig.mail, supportBcc: 'support@example.invalid' }, logger);

    expect(await mailer.sendSupport(recipient, 'Long enough message', 1, 'en')).toBe(true);
    expect(lines[0]).toMatchObject({ mail: 'support', bcc: 'configured', msg: 'Mail disabled: not sent' });
  });
});
