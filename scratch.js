require('dotenv').config();
const { Telegraf } = require('telegraf');
const bot = new Telegraf(process.env.TELEGRAM_TOKEN);
async function run() {
  try {
    const member = await bot.telegram.getChatMember(process.env.LOG_GROUP_ID, 123456789); // some test id
    console.log(member);
  } catch (e) {
    console.error(e.message);
  }
}
run();
