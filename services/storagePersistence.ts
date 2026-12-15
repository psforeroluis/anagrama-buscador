// Pide al navegador que no borre los datos de la app (partidas en IndexedDB y
// localStorage) cuando le falte espacio o tras días sin uso. En iPad y iPhone,
// Safari lo concede sobre todo a la app instalada en la pantalla de inicio.

import { logError } from './sync/diagnostics';

let request: Promise<boolean | null> | null = null;

/**
 * `true`: los datos están protegidos. `false`: el navegador puede borrarlos.
 * `null`: el navegador no permite saberlo. Se pide una sola vez por sesión.
 */
export const requestPersistentStorage = (): Promise<boolean | null> => {
    request ??= (async () => {
        const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
        if (!storage?.persist) return null;
        try {
            if (await storage.persisted?.()) return true;
            return await storage.persist();
        } catch (e) {
            logError('storagePersistence.request', e);
            return false;
        }
    })();
    return request;
};
