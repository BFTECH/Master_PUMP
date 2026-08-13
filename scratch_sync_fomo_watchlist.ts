import { connectDB } from './src/utils/db';
import { fomoWatchlistService } from './src/engines/fomo/FomoWatchlistService';
import FomoIdentity from './src/models/FomoIdentity';

const run = async () => {
    await connectDB();
    
    // Obtener todas las identidades activas
    const identities = await FomoIdentity.find({ isActive: true }).lean();
    console.log(`Found ${identities.length} active FomoIdentities... Syncing to Watchlist...`);
    
    let added = 0;
    
    for (const id of identities) {
        if (!id.wallet || id.handle === 'okmaya') continue;
        
        // El fomoWatchlistService creará/habilitará el handle en la lista
        const res = await fomoWatchlistService.smartAdd(id.wallet, 'system_sync');
        
        if (res.success || res.alreadyExists) {
            added++;
            // Asegurarnos de que el handle original también quede referenciado
            await fomoWatchlistService.resolveHandle(id.handle, id.wallet, 'system_sync');
        }
    }
    
    console.log(`\n🎉 Total wallets synced and enabled in FomoWatchlist: ${added}`);
    process.exit(0);
};

run().catch(console.error);
