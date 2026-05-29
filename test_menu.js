const mongoose = require('mongoose');
const { renderAlphaMenu } = require('/var/www/master_pump/dist/bot/menus/alphaMenu');
require('dotenv').config({ path: '/var/www/master_pump/.env' });

async function run() {
  await mongoose.connect(process.env.MONGO_URI);
  console.log('MongoDB Connected');
  try {
    const result = await renderAlphaMenu(0);
    console.log('Result:', result.text);
  } catch (err) {
    console.error('Error:', err);
  }
  mongoose.disconnect();
}
run();
