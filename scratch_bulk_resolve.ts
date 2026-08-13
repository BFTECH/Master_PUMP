import mongoose from 'mongoose';
import FomoWatchlist from './src/models/FomoWatchlist';
import FomoIdentity from './src/models/FomoIdentity';
import SmartWallet from './src/models/SmartWallet';

const rawData = [
  { handle: 'okmaya', wallet: 'DPvFPZgKrMpraaSA1RPDzQGgjPoAMdHdaDVyP3pFfNe9' },
  { handle: 'remarkably', wallet: '3PjpyZVequPQY2R4rEGo6REj1UgdapWE9LVkjDSk9pYH' },
  { handle: 'teddyxroo', wallet: '4N2wU7V4jPcJZbpJVmbspdXc4dgkcPZ1y2W4JSNLt1mD' },
  { handle: 'cryptokaleo', wallet: '5AhfPStn66hRYoNNDfJHSDgCH7fBbwMQZUECRrhTo62F' },
  { handle: 'roughablebee', wallet: 'C3QNZWfpiF89YSeAUjMHRMR8qqKn3caHcT6vv6Bb3i2R' },
  { handle: 'notanicecat69', wallet: '5fauxc5YgSLnSmSgjhsUq4iiYrnZc2iP7dajR6mSUwTM' },
  { handle: 'unipcs', wallet: 'FJDy9FDRy6bwGEUKuAC98bUtN8MkpE2pT7Dj7HE3Z7Q1' },
  { handle: 'altcoinist', wallet: 'Cu5hFXWAXcTkkpUwavv3P7eFw22GQCHTV32SSv2o7WSH' },
  { handle: 'litcigz', wallet: '7xaBBaWhmPKNxxfwg6LG1kniyqtayssmqr4uEe8p13N9' },
  { handle: 'disappeared', wallet: '8AvwEzEFS7Tq8EBNMnbFoNGupWRp84JTiR6p3jMXFArj' },
  { handle: 'gloriousugliesthare', wallet: '2VUWuX8jTNiiuxj9C4GbVRrtVVTHpJibFH4PFMBkKyVU' },
  { handle: 'crazypom', wallet: '2NuYNk1hViV34kkW6bVTMe8DxhnRbj1d5bmCAvCS84hv' },
  { handle: 'barron1776', wallet: 'HbgQjKgTF4kqLwfW31bJbYWyQodm255kSPvifnzA23jc' },
  { handle: 'mentallydisabled', wallet: 'FzcnrNExVwJFJMPWrmfkHcKeTfcjJ8EWT1K3qNFy6dd3' },
  { handle: 'degenone', wallet: 'kRdFdQzntrxG87bD8yUtLJNNJUo5BQoMz8tjYMDmrr4' },
  { handle: 'avgjoescrypto', wallet: '5zVedvk9ffJKwaoueQWKEAAAa1nutXKhaqmFxzwmvVkW' },
  { handle: 'clewguo', wallet: 'CbfECPomSocQGCEdghcq1zkYEDSVUVP761QMnRXwvyD9' },
  { handle: 'ic1cle___', wallet: '4x6s9CsmHAPfgmuEHq7h37cEecpzAxCNbKp9KVUzVNKc' },
  { handle: 'solarnius', wallet: '5wi4JevMgqSD6TZfdELVUa917r51otLqxQnKQ6zat86a' },
  { handle: 'vydamo_', wallet: 'EUmcT92EwzPTg5UaCutFBy9xZ1QuRfcKoKHDUMyBjnFN' },
  { handle: 'comebacktime', wallet: 'C8tEiTmthuEJFrCy7i46QMYyYQCxwEL6fNMCMrbvKiz2' },
  { handle: 'boosted', wallet: 'AZJ4G1bRA3zT8BkqyyTPppqCUY7j92arwYCjcR3KaMfQ' },
  { handle: 'solswizzle', wallet: '5T7FrK5a19xxVQ3J4vQy1e8JPgzKzrfo6aVMN3gEvR7p' },
  { handle: 'drillpig', wallet: '7eLYB5Lz7rNoWEudZT8axLvgDCueX2KDSQNMcA7LDTbR' },
  { handle: 'wallstreetbets', wallet: 'EJ7D3yjvTMdLs7dzcNDQfZCDY87QyvecDUqBphFYQDd4' },
  { handle: 'ocrxa', wallet: 'BnQpen1Hs9d1LSJYjTVdnC25s5ioK3bRrUA4KPpU4CJV' },
  { handle: 'vein', wallet: 'C3c418yRv5SiTMYNx8ZFUsFgvVbQeV4aQtLKpPNE7nFQ' },
  { handle: 'bigfishycapital', wallet: 'LbXFvWnXbbEqZ6J4452SUVF591uQmxpHcmBjwLp1MGD' },
  { handle: 'artofconviction', wallet: 'CxNbb41BpnvDKLWkDs3aiSZT7Q2wCpCC3eYHV62Ko8Up' },
  { handle: 'rapidtalltapir', wallet: '8658QyoJ9wg9mGqvxgzcvxaFZ8HHgQaSgYjFfJESWB1z' },
  { handle: 'tipik99', wallet: '912vRJ3RoHS2nxgH2H3SNz64GNy6oFpCGa5bsR9H9CBT' },
  { handle: 'catpizzatrades', wallet: '4Ecb6KzxbKQy19rAq7NNXrqLKcgDfcbZXP4yqCTzyo3A' },
  { handle: 'memekingdom', wallet: '85nH7PDLiEEn3A6CTV7XcoyyUV6W11xj45ExtjWx4CKU' },
  { handle: 'waitingfor100x', wallet: '3dwWsFs94egM7ZQpiVLtd45RhtmQPYTkZ9wgLicaDoAv' },
  { handle: 'cryptojuggler3', wallet: '7AY1paSDAwdUjo2vQGz5mU6LQuy2ESYJ1s46qJrLkrZr' },
  { handle: 'sozzz', wallet: 'G7EpFYTz4p7CpQczoMFmgXALPGgeMaog8xTf3PCrQEHM' },
  { handle: 'troublednoblecapybara', wallet: 'DxzCs3q5pudeGDPznHNkuGH8QNKLmSjDpENbcLDaP1B8' },
  { handle: 'opensecret', wallet: '4jrbTJywWJJdPHFrF8zFcAhaFc5Uj5y3ESpTJUfXzpgx' },
  { handle: 'admiralfinest', wallet: '2XwPwo42qmLmB1HzAXkCXNekhSjNGTAobfc4WUPACnTq' },
  { handle: 'hushedlonelybaboon', wallet: 'PREv4CPxnJXnv3SWVq1pnjxGqhxySD8NPzwgzxSxVrn' },
  { handle: 'sezerded', wallet: '6iXZzcxiix5VD41McJALeMaCJu3RUiBH7mqSH6bvxtDU' },
  { handle: 'blvnee', wallet: 'BLkrBWf6cCqMKCrfUaCAYRwLUeyh3baTkRr9ZRRJGcsm' },
  { handle: 'limedas', wallet: 'CACBACK1fFeyxVW7sXHuWaV3uwXGeT3Ac4QW7N9y6kEV' },
  { handle: 'figaro', wallet: '23ciXENUc8ykstRPRHECHou84VpZh9QHBSzLxrGjybYR' },
  { handle: 'mick_metric', wallet: '2mqo4axtFrpsVWVUAahV6wNqqJgefaRi38jybgQcSTpn' },
  { handle: 'mirkoo', wallet: '4CdGejCWqGWxVpv1qcVJR3VhpARsxGocZuMhyXPd7cLT' },
  { handle: 'thattraderguy', wallet: 'DJuLyjNZjJZqfrMwzg7NuQh9Ve5EThaNN51VASoXEwVu' },
  { handle: 'k_ade_', wallet: '4UNg7eoppaujUALWvCXq9SxUjuNp7mEZobp4J6KgwH9s' },
  { handle: 'humbleundergod', wallet: 'FgwDEu2pw7pqSzZs3NpspmtXy2hfkTRFUdT6baWhcPpM' },
  { handle: 'uncleandy', wallet: '8NDdD2GDA1ycRuJT36NQA4nub1YWFffhYyemBpxPUeH9' },
  { handle: 'youversusyou', wallet: 'EBfZhyyqN1nif4RVFpJk341hEJ4KyWEkWjLUmRYsb1Zd' },
  { handle: 'badabeepp', wallet: 'EArbLvWf5xo6JZfVpfk7ANUThZEwMNhYcptP7eKg5qgs' },
  { handle: 'smol_intern', wallet: 'CJDjRAjigb3UdsjxaV7AiMchhJV6qAcc3SjrSLFyytE3' },
  { handle: 'casino847', wallet: '3UdzAJCsou9eL7FDbGm4RLNkfMQTZJYquxwc3PYYhPNG' },
  { handle: 'richtardio', wallet: '5kgnyPTFPih6wi3o78VhCZwW4ETAL4ZpWDGKH4Z1PAzE' },
  { handle: 'deeze', wallet: 'ELXarhHXtFydYLJ3cZ3NbEFRsP85TSfkW9YXhQtWnWgc' },
  { handle: 'gginvestments', wallet: 'G4cLe8Ysgy9sgo2DYAtrPs6Ueqoy63L17Dp5ohRYMuk1' },
  { handle: 'harrisontrades', wallet: 'yoiuin5NcCkjdUARyb4CKijbrfb7xnNSFDeAEVN8zVz' },
  { handle: 'josea95014', wallet: '5NMGqKvhr2F6okFVQFph7y9irMxFSBiistR4QKys9N3E' },
  { handle: 'plottwisst', wallet: 'HTpumppos77vJbxekoSEFsi6HejDLknn6tRngFNptDzR' },
  { handle: 'zukohere', wallet: '4Yjt7LuPYwNcyZQfPLeMfBYJM6k78E6Z3bckYV5gk9i6' },
  { handle: 'venomcrypto_', wallet: '85VxXo2TQEJRfrQDZ4CriqzLHm1W1J2oqxbHdZ1TJhdx' },
  { handle: 'rebelwithsnacks', wallet: 'EejR6R2QCuyNXbuqq3EjAyVbHiXLKtnN3qYunQtbaHKP' },
  { handle: 'cetsisgoldcats', wallet: 'AN6ZgjpT4MGemJ3hyXMvJsmBL6qJfbdfS2W2ManjP96t' },
  { handle: 'watchingmarkets', wallet: 'BYdcTWAaD3Ct3wFvH42GsrWNDt3ZEM77RLgnRn37zqxA' },
  { handle: 'manofwar', wallet: '4EPBt63ESeyhc3KxWgfUwr3BtQbu4oQQ9mpgCVgZoikS' },
  { handle: 'abelnavarro', wallet: 'Bw1gcVfitc9mpG5WysyBi68S3p3PzZD7HLskv7sVgRuJ' },
  { handle: 's226', wallet: 'Em5EMwoUuYo7M7CGNQiux8qmmuJmMc4RvHxMT6Jfh4BN' },
  { handle: '0xnobi', wallet: '6u9QjxLnGV4JGVQt7bATiwFUH25mVkLBGeNShGYL3yQr' },
  { handle: 'kr_kimkk', wallet: '62F1n9j3y8jQyPXXxwyAVdrLTPNdu6YcQpaUrvnodpiy' },
  { handle: 'cryptoaeon', wallet: '2wUAevs8LTJoy9Yu2yKGBVCprmucrxrH53sRk2tZVv3X' },
  { handle: 'wishgmi', wallet: '8FUXYroNe41WfKEs2A2PJZjTS4zLgLPanp7Nb9y7kU5K' },
  { handle: 'brocciu', wallet: '8VBpGekrVxA68DqgYf2pcp8i7aZiZcNqxQwfagj6C4tA' },
  { handle: 'student', wallet: 'FVBEgkYtivf3Z1ESVo8PMad45nscUMGLBwWqKvM5Qqr1' },
  { handle: 'cryptodylnews', wallet: '4sGrLxnsBG3RbWzZNc34kWFMDHeStyVveNCxBmqUfq7t' },
  { handle: '0dysseus', wallet: 'ABkpG91A8hUAZsQ9P7ZsJWRhMjWwjMo4qTTnaNzJ28Fa' },
  { handle: 'potatmayne', wallet: '5mSZfihUFNJR4Q8XbDCgbGqGG8pYoGpcAF9HHp3NHCLC' },
  { handle: 'monkotbe', wallet: '2RXTJa89FLfjJVfH5cEB6yaJxkhSxA3gxQSFpGpcUsPc' },
  { handle: 'prevaile', wallet: 'G1biK1ioodbCMt2wCN75Gm43vxJft2pjdt9z59ACPxZ1' },
  { handle: 'pyro', wallet: 'HD5Au3uErSReiH3eePgAq89dNXEM7ZcXeyZA2AZ9Z4EA' },
  { handle: 'lordarbiter', wallet: '3uXZjuSPvdRQrsTPmQW5XzoZUh44e5Xo6QiLKk2TYKYg' },
  { handle: 'rugdalio', wallet: 'CCJse5dhueP8GxJEfHQuGHue5bb9ECGY5FbJ9VgzxiRv' },
  { handle: 'xbrazilzz', wallet: 'EioSTsdo3YDfgAGHidgszdXNqLbg8rzZdbdXfcnwLBNL' },
  { handle: 'cryopalmar', wallet: 'DPec1ia325oxaYox7XnDyv9RD5gGBU6Fu1Srs31aQU3w' },
  { handle: 'tigerredboom', wallet: '2UVnAnpyKGDQdV499kBF878M9cgWS2Ax6doN39AcJuas' },
  { handle: 'pinkyndthegainz', wallet: '4DGo7rTAV9MixZDLtJPeULMkHZVUYpSghRcdobNU2rLu' },
  { handle: 'rosiemagnetic', wallet: '6wbp1ub9mzP4jAGu2dUxidiSE5fFxZcMTMSmmmbgpv7b' },
  { handle: 'tggme', wallet: 'FuvLRwBrdVkPtQDrrKusF1A6K6d2KF8K1B364JDuMChF' },
  { handle: 'everythingempt0', wallet: '7yFfK5PCorQqbCAHrvdshYBFCe3nuuSot3SjtoycN5sW' },
  { handle: 'cefuli', wallet: '2EnnN8shT1jr1QRutqdPzkzaWtB33baRKUwfPaxSo7Pe' },
  { handle: 'dtrain22k', wallet: '12a1AEHBkQz5MUKJWvctg7h6uArbFhQxmaDb5WcVJ1oR' },
  { handle: 'imim', wallet: 'EeeWE4iRrYzqePHtUkS5MtAhdi6f4GvowZwdb5aHHPiW' },
  { handle: 'dormant_cell', wallet: 'BGAvMMda4SLqds5XCoS5Pn8iHbxmpHjGCxZveUmVY5ap' },
  { handle: 'huhuhu69420', wallet: 'BYakCcPdRFztAHrMAxRZywroeo24FvfkRjtdNt7n6JhH' },
  { handle: 'panceramic', wallet: '7zJELR5VBoetx6PMCeQmd6DjKpqNnLEaZexk32ThZrC2' },
  { handle: 'islandbound_', wallet: 'A4JnQW1L8xZbnPMTvQc2RZK7gfAPCgnLHjW37fpaw9sz' },
  { handle: 'adamziz', wallet: '2GKpFFehqF2VknP6TNrh5pnbpGhFA9aiNGaLWbwRLcGS' },
  { handle: 'neetguy', wallet: '4Y2MgwWzHzGVFeq52o6BP1nFXA8NQFxSW9q3peVyzTfh' },
  { handle: 'redvelvet', wallet: 'ADLEv871n3iRQzoNJok1w4ZnPXK7CpdxNnPZ2pJHb8xe' },
  { handle: 'leftcurvemaxing', wallet: '4t5nPKrKC2BX7RBLv7Gm5MghFMvgoXTQFg8KSy4QdM6V' },
  { handle: 'fihver', wallet: 'cJ3QURb2ocSuaos946C21EbgK5bwXd6f7HGhPaNy9WS' }
];

async function processBulk() {
  await mongoose.connect('mongodb://127.0.0.1:27017/master_pump');
  
  // Explicitly ensure okmaya is NOT inserted or updated!
  const filtered = rawData.filter(item => item.handle.toLowerCase() !== 'okmaya');
  console.log(`Procesando ${filtered.length} handles (excluyendo okmaya)...`);

  // Explicitly delete okmaya if it exists
  await FomoWatchlist.deleteOne({ handle: 'okmaya' });
  await FomoIdentity.deleteOne({ handle: 'okmaya' });
  await SmartWallet.deleteOne({ address: 'DPvFPZgKrMpraaSA1RPDzQGgjPoAMdHdaDVyP3pFfNe9' });

  let updatedCount = 0;
  let newCount = 0;

  for (const item of filtered) {
    const handle = item.handle.toLowerCase();
    const wallet = item.wallet;

    // Upsert Watchlist
    const wl = await FomoWatchlist.findOne({ handle });
    if (wl) {
      wl.wallet = wallet;
      wl.identityStatus = 'resolved';
      wl.lastVerifiedAt = new Date();
      await wl.save();
      updatedCount++;
    } else {
      await FomoWatchlist.create({
        source: 'fomo',
        type: 'handle',
        handle,
        wallet,
        identityStatus: 'resolved',
        enabled: true,
        addedBy: 'bulk_console_capture',
        lastVerifiedAt: new Date()
      });
      newCount++;
    }

    // Upsert FomoIdentity
    await FomoIdentity.updateOne(
      { handle },
      { $set: { wallet, source: 'console_capture', verificationSource: 'console_capture', isActive: true, tiers: ['VERIFIED'] } },
      { upsert: true }
    );
  }

  console.log(`✅ PROCESO COMPLETADO:`);
  console.log(`   - Handles actualizados en Watchlist: ${updatedCount}`);
  console.log(`   - Handles totalmente nuevos creados: ${newCount}`);

  const totalResolved = await FomoWatchlist.countDocuments({ identityStatus: 'resolved' });
  const totalUnresolved = await FomoWatchlist.countDocuments({ identityStatus: 'unresolved' });
  const okmayaCount = await FomoWatchlist.countDocuments({ handle: 'okmaya' });

  console.log(`\n📊 ESTADO FINAL DE LA BASE DE DATOS:`);
  console.log(`   - Total Resueltos: ${totalResolved}`);
  console.log(`   - Total Pendientes: ${totalUnresolved}`);
  console.log(`   - Okmaya en DB: ${okmayaCount} (debe ser 0)`);

  await mongoose.disconnect();
}

processBulk().catch(console.error);
