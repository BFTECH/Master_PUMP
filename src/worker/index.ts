import dotenv from 'dotenv';
import { connectDB } from '../utils/db';

dotenv.config();

// Conectar a la DB
connectDB();

console.log('👷 Token Worker iniciado y escuchando transacciones...');

// Lógica de microtráfico y distribución se implementará aquí
setInterval(() => {
    // Placeholder para tareas periódicas
}, 60000);
