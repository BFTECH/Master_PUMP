import mongoose from 'mongoose';
import FomoWatchlist from './src/models/FomoWatchlist';

const handlesList = [
  "CryptoKaleo", "TeddyxROO", "RoughAbleBee", "unipcs", "notanicecat69", "Litcigz", 
  "0xAvast", "Altcoinist", "mentallydisabled", "clewguo", "crazypom", "GloriousUgliestHare", 
  "degenone", "disappeared", "Barron1776", "bigfishycapital", "drillpig", "solarnius", 
  "Ic1cle___", "SolSwizzle", "ComebackTime", "AvgJoesCrypto", "MemeKingdom", "vydamo_", 
  "TroubledNobleCapybara", "boosted", "ArtofConviction", "degengigi", "ocrxa", "CatPizzaTrades", 
  "theveeman", "admiralfinest", "waitingfor100x", "vein", "sozzz", "Sniffdegoat", 
  "opensecret", "sezerded", "HushedLonelyBaboon", "tipik99", "RapidTallTapir", "UncleAndy", 
  "blvnee", "gginvestments", "2kPrio", "wishgmi", "limedas", "mick_metric", 
  "HumbleUnderGod", "thattraderguy", "k_ade_", "JoseA95014", "potatmayne", "sunnydog06", 
  "0xnobi", "plottwisst", "PinkyndTheGainz", "Colby", "MANOFWAR", "abelnavarro", 
  "zukohere", "cetsisgoldcats", "youversusyou", "badabeepp", "RugDalio", "0dysseus", 
  "figaro", "lordarbiter", "tggme", "gundam", "neetguy", "richtardio", 
  "xbrazilzz", "_logjam", "MoneyLord", "cryptojuggler3", "dtrain22k", "student", 
  "0xjumpman", "remarkably", "Thokani", "f4vel", "AdamZiz", "harrisontrades", 
  "Samisa_btc", "s226", "monkotbe", "ClintEthwood", "Mirkoo", "Cryptoaeon", 
  "cefuli", "slowcook", "rosiemagnetic", "dormant_cell", "RektFrog", "imim", 
  "JG_onchain", "CryoPalmar", "huhuhu69420"
];

async function insertMissing() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump');
  
  let added = 0;
  for (const h of handlesList) {
    const handle = h.toLowerCase();
    const existing = await FomoWatchlist.findOne({ handle });
    if (!existing) {
      await FomoWatchlist.create({
        source: 'fomo',
        type: 'handle',
        handle: handle,
        identityStatus: 'unresolved',
        enabled: true,
        addedBy: 'leaderboard_import'
      });
      added++;
    }
  }
  
  console.log(`✅ ${added} nuevos handles insertados como unresolved en la base de datos.`);
  await mongoose.disconnect();
}

insertMissing().catch(console.error);
