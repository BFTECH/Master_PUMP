import mongoose from 'mongoose';
import FomoWatchlist from './src/models/FomoWatchlist';

async function addHandle() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump');
  
  const handle = 'okmaya';
  
  const existing = await FomoWatchlist.findOne({ handle });
  if (existing) {
    console.log(`Handle ${handle} already exists.`);
  } else {
    await FomoWatchlist.create({
      source: 'fomo',
      type: 'handle',
      handle: handle,
      identityStatus: 'unresolved',
      enabled: true,
      addedBy: 'antigravity_admin'
    });
    console.log(`Successfully added @${handle} to FomoWatchlist as unresolved.`);
  }
  
  await mongoose.disconnect();
}

addHandle().catch(console.error);
