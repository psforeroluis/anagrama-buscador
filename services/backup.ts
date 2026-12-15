// Copia de seguridad en un único fichero .json: partidas, palabras vetadas,
// candidatas de diccionario y plantillas de letras aprendidas. Sirve para no
// perder los tableros al cambiar de navegador o de móvil, ni si el navegador
// borra los datos del aparato. En iPad se guarda con el menú de compartir.

import { Game, isValidGame, listGames, saveGame } from './gamesStore';
import { loadBlocked, saveBlocked } from './wordBlocklist';
import { exportTemplates, importTemplates } from './glyphStore';
import { loadCandidates, saveCandidates } from './wordCandidates';
import { logError } from './sync/diagnostics';

const FORMAT = 'anagrama-backup';
const VERSION = 1;

interface Backup {
    format: string;
    version: number;
    exportedAt: string;
    games: Game[];
    blocked: string[];
    glyphs: { letter: string; bits: string }[];
    candidates?: string[];
}

export interface ImportSummary {
    games: number;
    gamesRenamed: number;
    blocked: number;
    glyphs: number;
    candidates: number;
}

export const buildBackup = async (): Promise<Backup> => ({
    format: FORMAT,
    version: VERSION,
    exportedAt: new Date().toISOString(),
    games: await listGames(),
    blocked: loadBlocked(),
    glyphs: await exportTemplates(),
    candidates: loadCandidates(),
});

const LAST_BACKUP_KEY = 'anagrama.lastBackupAt.v1';
/** Días con cambios sin copia a partir de los cuales se recuerda hacerla. */
export const REMIND_AFTER_DAYS = 7;
const DAY_MS = 86_400_000;

/** Hora de la última copia guardada o compartida en este aparato; `null` si nunca. */
export const getLastBackupAt = (): number | null => {
    try {
        const value = Number(localStorage.getItem(LAST_BACKUP_KEY));
        return Number.isFinite(value) && value > 0 ? value : null;
    } catch (e) { logError('backup.getLastBackupAt', e); return null; }
};

const markBackedUp = () => {
    try { localStorage.setItem(LAST_BACKUP_KEY, String(Date.now())); }
    catch (e) { logError('backup.markBackedUp', e); }
};

/**
 * ¿Toca recordar la copia? Solo si alguna partida se ha editado después de la
 * última copia y esa copia tiene más de `REMIND_AFTER_DAYS` días (o no hay ninguna).
 */
export const backupIsDue = (games: Game[], lastBackupAt: number | null = getLastBackupAt(), now = Date.now()): boolean => {
    // Una partida recién creada y sin tocar no tiene nada que perder.
    const edited = games.filter(g => g.updatedAt > g.createdAt);
    if (edited.length === 0) return false;
    if (lastBackupAt === null) return true;
    const lastEdit = Math.max(...edited.map(g => g.updatedAt));
    return lastEdit > lastBackupAt && now - lastBackupAt >= REMIND_AFTER_DAYS * DAY_MS;
};

/** Genera el fichero de la copia, listo para compartir o descargar. */
export const prepareBackupFile = async (): Promise<File> => {
    const backup = await buildBackup();
    const stamp = new Date().toISOString().slice(0, 10);
    return new File([JSON.stringify(backup, null, 1)], `anagrama-partidas-${stamp}.json`, { type: 'application/json' });
};

/** Safari solo abre el menú de compartir durante un toque reciente: hay que pedir otro. */
export class ShareNeedsTapError extends Error {
    constructor() { super('Hace falta tocar otra vez para compartir la copia.'); }
}

// En iPad y móvil, el menú de compartir permite "Guardar en Archivos" (iCloud
// Drive). En el ordenador una descarga normal es más cómoda.
const canShareFile = (file: File): boolean =>
    typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0
    && typeof navigator.share === 'function' && !!navigator.canShare?.({ files: [file] });

const download = (file: File) => {
    const url = URL.createObjectURL(file);
    const link = document.createElement('a');
    link.href = url;
    link.download = file.name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    // Damos margen a que el navegador arranque la descarga antes de soltar la URL.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
};

/**
 * Entrega la copia: menú de compartir en pantallas táctiles, descarga en el resto.
 * Devuelve `cancelled` si se cerró el menú sin guardar; entonces no cuenta como copia.
 */
export const deliverBackupFile = async (file: File): Promise<'shared' | 'downloaded' | 'cancelled'> => {
    if (canShareFile(file)) {
        try {
            await navigator.share({ files: [file], title: file.name });
            markBackedUp();
            return 'shared';
        } catch (e) {
            const name = (e as DOMException)?.name;
            if (name === 'AbortError') return 'cancelled';
            if (name === 'NotAllowedError') throw new ShareNeedsTapError();
            logError('backup.share', e);
            // Cualquier otro fallo del menú: mejor una descarga que nada.
        }
    }
    download(file);
    markBackedUp();
    return 'downloaded';
};

/**
 * Restaura una copia SIN borrar lo que ya tienes: las partidas se añaden y, si
 * una viene con un id que ya existe pero es otra partida, se le da uno nuevo.
 * Perder tableros por importar es justo lo que esto viene a evitar.
 */
export const restoreBackup = async (json: string): Promise<ImportSummary> => {
    let parsed: Backup;
    try {
        parsed = JSON.parse(json);
    } catch {
        throw new Error('El fichero no es un JSON válido.');
    }
    if (!parsed || parsed.format !== FORMAT) {
        throw new Error('Ese fichero no es una copia de Anagrama.');
    }
    if (typeof parsed.version !== 'number' || parsed.version > VERSION) {
        throw new Error('La copia es de una versión más nueva de la app.');
    }
    if (!Array.isArray(parsed.games)) {
        throw new Error('La copia no contiene una lista de partidas válida.');
    }

    const summary: ImportSummary = { games: 0, gamesRenamed: 0, blocked: 0, glyphs: 0, candidates: 0 };

    const existing = await listGames();
    const existingById = new Map(existing.map(g => [g.id, g]));
    const usedNames = new Set(existing.map(g => g.name));
    const signature = (g: Game) => g.board.letters.join('') + '|' + g.board.blanks.join('') + '|' + g.rack + '|' + g.blanks;

    for (const game of parsed.games ?? []) {
        if (!isValidGame(game)) continue;

        const clash = existingById.get(game.id);
        // Mismo id, tablero y atril: es la misma partida, no la duplicamos.
        if (clash && signature(clash) === signature(game)) continue;

        // Dos partidas con el mismo nombre en la lista no hay quien las
        // distinga, así que la que llega se marca como importada.
        let name = game.name;
        if (usedNames.has(name)) {
            name = `${game.name} (importada)`;
            let n = 2;
            while (usedNames.has(name)) name = `${game.name} (importada ${n++})`;
            summary.gamesRenamed++;
        }
        usedNames.add(name);

        const record: Game = clash
            ? { ...game, name, id: `${game.id}-import-${Date.now()}-${Math.random().toString(36).slice(2, 6)}` }
            : { ...game, name };

        await saveGame(record, 'edit');
        existingById.set(record.id, record);
        summary.games++;
    }

    if (Array.isArray(parsed.blocked)) {
        const before = loadBlocked();
        const merged = Array.from(new Set([...before, ...parsed.blocked.filter(w => typeof w === 'string')]));
        saveBlocked(merged);
        summary.blocked = merged.length - before.length;
    }

    if (Array.isArray(parsed.glyphs)) {
        summary.glyphs = await importTemplates(parsed.glyphs);
    }

    if (Array.isArray(parsed.candidates)) {
        const before = loadCandidates();
        const merged = saveCandidates([...before, ...parsed.candidates.filter(w => typeof w === 'string')]);
        summary.candidates = merged.length - before.length;
    }

    return summary;
};
