// Simulador para la comparación local (precedente: api_eauction_v2/scripts/compare-v1/nodemailer.stub.js): nunca envía
// correo. Reemplaza src/libs/nodemailer.js en la copia local del API 1, con las mismas exportaciones.
const info = { accepted: ['simulated'], rejected: [], messageId: 'simulated' };
const fake = { sendMail: (m, cb) => { if (cb) cb(null, info); return Promise.resolve(info); }, verify: async () => true, close: () => {} };
const transporter = fake;
const transporterBulk = fake;
const contentMessage = () => ({ subject: 'simulated', html: 'simulated' });
const emailRateLimit = (req, res, next) => next();
const sendEmail = async () => ({ success: true, messageId: 'simulated' });
const validateEmail = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email ?? ''));
const sanitizeInput = (input) => String(input ?? '').replace(/[<>]/g, '');
module.exports = { transporter, transporterBulk, contentMessage, emailRateLimit, sendEmail, validateEmail, sanitizeInput };
