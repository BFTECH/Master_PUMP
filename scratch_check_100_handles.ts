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

async function checkHandles() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump');
  
  const lowerHandles = handlesList.map(h => h.toLowerCase());
  
  const existingInDb = await FomoWatchlist.find({ handle: { $in: lowerHandles } }).lean();
  
  const existingMap = new Map(existingInDb.map(item => [item.handle?.toLowerCase() || '', item]));
  
  const resolved = [];
  const unresolved = [];
  const missing = [];
  
  for (const h of handlesList) {
    const item = existingMap.get(h.toLowerCase());
    if (!item) {
      missing.push(h);
    } else if (item.identityStatus === 'resolved' && item.wallet) {
      resolved.push({ handle: h, wallet: item.wallet });
    } else {
      unresolved.push(h);
    }
  }
  
  console.log(`TOTAL REVISADOS: ${handlesList.length}`);
  console.log(`RESUELTOS EN DB: ${resolved.length}`);
  console.log(`PENDIENTES/UNRESOLVED EN DB: ${unresolved.length}`);
  console.log(`NO EXISTEN EN DB: ${missing.length}`);
  
  console.log("\n--- EJEMPLOS NO EXISTENTES ---");
  console.log(missing.slice(0, 20));
  
  await mongoose.disconnect();
}

checkHandles().catch(console.error);
