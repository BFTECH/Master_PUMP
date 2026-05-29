const { Telegraf } = require('telegraf');
require('dotenv').config({ path: '/var/www/master_pump/.env' });

const bot = new Telegraf(process.env.TELEGRAM_TOKEN);
const groupId = process.env.LOG_GROUP_ID;

bot.telegram.sendMessage(groupId, "🧪 **Prueba de conexión:** El bot tiene permisos para enviar mensajes en este grupo.", { parse_mode: 'Markdown' })
  .then((msg) => console.log('Message sent successfully:', msg.message_id))
  .catch((err) => console.error('Error sending message:', err.message));
