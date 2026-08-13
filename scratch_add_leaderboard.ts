import mongoose from 'mongoose';
import FomoWatchlist from './src/models/FomoWatchlist';

async function addHandles() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump');
  
  const handles = [
    'Aurelius0121',
    'f4vel',
    'unipcs',
    'ether_monk',
    'change',
    'The_Solstice',
    'loganlim_x'
  ];
  
  for (const h of handles) {
    const handle = h.toLowerCase();
    const existing = await FomoWatchlist.findOne({ handle });
    if (existing) {
      console.log(`Handle @${handle} already exists (status: ${existing.identityStatus}).`);
      if (existing.identityStatus === 'resolved') {
        console.log(`Wallet already resolved for @${handle}: ${existing.wallet}`);
      }
    } else {
      await FomoWatchlist.create({
        source: 'fomo',
        type: 'handle',
        handle: handle,
        identityStatus: 'unresolved',
        enabled: true,
        addedBy: 'antigravity_admin'
      });
      console.log(`Added @${handle} to FomoWatchlist as unresolved.`);
    }
  }
  
  await mongoose.disconnect();
}

addHandles().catch(console.error);
