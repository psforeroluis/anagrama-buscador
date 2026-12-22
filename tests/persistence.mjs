import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const directory = await mkdtemp(join(tmpdir(), 'anagrama-tests-'));
const values = new Map();
let denyWrites = false;
globalThis.localStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { if (denyWrites) throw new Error('sin cuota'); values.set(key, value); },
    removeItem: key => values.delete(key),
};
try {
    // Un único bundle comparte el estado de persistencia entre copias y partidas.
    await build({ stdin: { contents: `export * from './services/gamesStore'; export * from './services/backup'; export * from './services/playScore'; export * from './services/boardLayout';`, resolveDir: process.cwd() }, bundle: true, platform: 'node', format: 'esm', outfile: join(directory, 'services.mjs') });
    const api = await import(pathToFileURL(join(directory, 'services.mjs')));
    const first = api.createGame('Primera');
    const second = api.createGame('Segunda');
    assert.deepEqual([first.myScore, first.rivalScore], [0, 0], 'una partida nueva empieza 0 a 0');

    // Capturas: qué cuenta como jugada del rival y qué como nuevo punto de partida.
    const put = (b, row, col, word, down = false) => [...word].reduce((acc, ch, i) => ({
        ...acc, letters: api.setCell(acc.letters, down ? row + i : row, down ? col : col + i, ch),
    }), b);
    const started = put(put(api.emptyBoard(), 7, 5, 'casa'), 7, 5, 'cama', true);
    const withRival = put(started, 7, 9, 's');
    assert.equal(api.continuesFrom(api.emptyBoard(), started), false, 'una partida empezada no es una jugada');
    assert.equal(api.continuesFrom(started, started), true, 'la misma captura no cambia nada');
    assert.equal(api.continuesFrom(started, withRival), true, 'una jugada más es la del rival');
    assert.equal(api.detectPlay(started, withRival).word, 'CASAS');
    assert.equal(api.continuesFrom(withRival, started), false, 'si faltan fichas es otro tablero');
    await Promise.all([api.saveGame(first), api.saveGame(second)]);
    assert.equal((await api.listGames()).length, 2, 'las escrituras simultáneas conservan ambas partidas');
    const updated = { ...first, rack: 'casa', blanks: 1 };
    await Promise.all([api.saveGame({ ...first, rack: 'ca' }), api.saveGame(updated)]);
    assert.equal((await api.listGames()).find(g => g.id === first.id).rack, 'casa');
    const now = Date.now();
    const day = 86_400_000;
    const recent = { ...first, id: 'r', uses: 0, updatedAt: now };
    const older = { ...first, id: 'o', uses: 99, updatedAt: now - 20 * day };
    const oldest = { ...first, id: 'x', uses: 99, updatedAt: now - 60 * day };
    assert.deepEqual(api.sortByRecent([oldest, recent, older]).map(g => g.id), ['r', 'o', 'x'],
        'la última acción va primero, aunque otra se haya jugado mucho más');
    const opened = { ...older, lastUsedAt: now + 1000 };
    assert.equal(api.sortByRecent([recent, opened])[0].id, 'o', 'abrir una partida en este aparato la sube');
    assert.equal(api.lastActionAt({ ...older, lastUsedAt: undefined }), older.updatedAt, 'sin lastUsedAt cuenta la última edición');
    assert.equal(api.lastActionAt({ ...older, lastUsedAt: older.updatedAt - 5 }), older.updatedAt, 'una edición remota más nueva también cuenta');
    const untouched = { ...first, id: 'u', createdAt: now - 30 * day, updatedAt: now - 30 * day };
    const edited = { ...first, id: 'e', createdAt: now - 30 * day, updatedAt: now - day };
    assert.equal(api.backupIsDue([untouched], null, now), false, 'sin ediciones no se pide copia');
    assert.equal(api.backupIsDue([edited], null, now), true, 'con ediciones y sin copia se pide');
    assert.equal(api.backupIsDue([edited], now - 2 * day, now), false, 'una copia de hace 2 días aún vale');
    assert.equal(api.backupIsDue([edited], now - 10 * day, now), true, 'copia vieja y cambios después: se pide');
    assert.equal(api.backupIsDue([{ ...edited, updatedAt: now - 12 * day }], now - 10 * day, now), false, 'sin cambios desde la copia no se pide');
    const backup = game => JSON.stringify({ format: 'anagrama-backup', version: 1, games: [game] });
    assert.equal(api.isValidGame({ ...first, board: { ...first.board, letters: ['x'.repeat(15), ...first.board.letters.slice(1)] } }), true);
    assert.equal(api.isValidGame({ ...first, board: { ...first.board, letters: ['!'.repeat(15), ...first.board.letters.slice(1)] } }), false,
        'un tablero importado no admite símbolos ajenos al juego');
    assert.equal(api.isValidGame({ ...first, board: { ...first.board, blanks: ['1' + '0'.repeat(14), ...first.board.blanks.slice(1)] } }), false,
        'un comodín importado debe ocupar una casilla con letra');
    assert.equal((await api.restoreBackup(backup(updated))).games, 0, 'una copia idéntica no se duplica');
    assert.equal((await api.restoreBackup(backup({ ...updated, rack: 'sol' }))).games, 1, 'conserva un atril distinto');
    assert.equal((await api.restoreBackup(backup({ ...updated, blanks: 2 }))).games, 1, 'conserva comodines distintos');
    denyWrites = true;
    await assert.rejects(api.saveGame({ ...updated, rack: 'fallo' }), /sin cuota/, 'el error de guardado llega al consumidor');
    denyWrites = false;
    await api.saveGame({ ...updated, rack: 'recuperado' });
    assert.equal((await api.listGames()).find(g => g.id === first.id).rack, 'recuperado', 'la cola sigue funcionando tras un error');
    await api.deleteGame(second.id);
    assert.equal((await api.listGames()).some(g => g.id === second.id), false);
    // Revisiones y lápidas.
    const stored = () => api.listAllGames().then(all => all.find(g => g.id === first.id));
    const rev0 = (await stored()).rev;
    await api.saveGame({ ...updated, rack: 'otra' });
    assert.equal((await stored()).rev, rev0 + 1, 'una edición sube rev');
    assert.equal((await stored()).editedBy, api.getDeviceId(), 'y anota el aparato');
    await api.saveGame({ ...(await stored()), rack: 'abierta' }, 'usage');
    assert.equal((await stored()).rev, rev0 + 1, 'abrir una partida no sube rev');
    await api.saveGame({ ...(await stored()), syncedRev: 99 }, 'remote');
    assert.equal((await stored()).syncedRev, 99, 'un guardado remoto conserva syncedRev');
    await api.saveGame({ ...(await stored()), syncedRev: 1, rack: 'sinsync' });
    assert.equal((await stored()).syncedRev, 99, 'una edición con una copia desfasada no pisa syncedRev');
    const tomb = api.createGame('Para borrar');
    await api.saveGame(tomb);
    await api.deleteGame(tomb.id);
    assert.equal((await api.listGames()).some(g => g.id === tomb.id), false, 'borrar oculta la partida');
    assert.equal((await api.listDeletedGames()).some(g => g.id === tomb.id), true, 'y la deja en la papelera');
    assert.ok((await api.listAllGames()).find(g => g.id === tomb.id).board, 'la lápida conserva el contenido');
    await api.saveGame({ ...tomb, name: 'Restaurada' });
    assert.equal((await api.listGames()).some(g => g.id === tomb.id), true, 'guardar sin lápida la restaura');
    await api.deleteGame(tomb.id);
    await api.purgeDeleted(Date.now() + 31 * 86_400_000);
    assert.equal((await api.listAllGames()).some(g => g.id === tomb.id), false, 'la purga elimina lápidas de más de 30 días');
    // Partida antigua sin `rev` (cuenta como 1): la primera edición la sube a 2.
    const legacy = api.createGame('Antigua');
    delete legacy.rev;
    await api.saveGame(legacy, 'remote');
    await api.saveGame({ ...legacy, rack: 'a' }, 'edit');
    assert.equal((await api.listAllGames()).find(g => g.id === legacy.id).rev, 2, 'rev ausente cuenta como 1 y la edición suma uno');
    // Origen `copy`: rev 1, syncedRev 0, sin sumar.
    const copy = { ...api.createGame('Copia (conflicto)'), rev: 7 };
    await api.saveGame(copy, 'copy');
    const savedCopy = (await api.listAllGames()).find(g => g.id === copy.id);
    assert.equal(savedCopy.rev, 1, 'la copia empieza en rev 1');
    assert.equal(savedCopy.syncedRev, 0, 'y queda pendiente');
    // Un servidor que vuelve atrás: se conserva lo local, queda pendiente y se avisa.
    await api.saveGame({ ...savedCopy, rev: 5, syncedRev: 5 }, 'remote');
    const rewound = await api.saveGame({ ...savedCopy, rev: 3, syncedRev: 3 }, 'remote');
    assert.match(rewound.notice ?? '', /versión anterior/, 'avisa de que el servidor volvió atrás');
    assert.equal((await api.listAllGames()).find(g => g.id === copy.id).syncedRev, 0, 'y vuelve a quedar pendiente');
    // Purga exacta por ids: elimina lápidas recientes que el servidor ya purgó.
    const gone = api.createGame('Purgada por el servidor');
    await api.saveGame(gone, 'edit');
    await api.deleteGame(gone.id);
    await api.purgeDeleted(Date.now(), [gone.id]);
    assert.equal((await api.listAllGames()).some(g => g.id === gone.id), false, 'purgeDeleted con ids elimina esas lápidas aunque sean recientes');
    values.clear();
    globalThis.indexedDB = { open() {
        const request = {};
        queueMicrotask(() => {
            request.result = { transaction() {
                const transaction = { objectStore: () => ({
                    getAll() {
                        const read = {};
                        queueMicrotask(() => { read.result = [first, second]; read.onsuccess(); transaction.oncomplete(); });
                        return read;
                    },
                    put() {
                        const write = {};
                        queueMicrotask(() => { write.error = new Error('IndexedDB no disponible'); write.onerror(); });
                        return write;
                    },
                }) };
                return transaction;
            } };
            request.onsuccess();
        });
        return request;
    } };
    const primary = await import(pathToFileURL(join(directory, 'services.mjs')).href + '?primary');
    assert.equal((await primary.listGames()).length, 2);
    await primary.saveGame(updated);
    assert.equal((await primary.listGames()).length, 2, 'al fallar IndexedDB el respaldo conserva las otras partidas');
    const reloaded = await import(pathToFileURL(join(directory, 'services.mjs')).href + '?reloaded');
    assert.equal((await reloaded.listGames()).find(g => g.id === first.id).rack, 'casa', 'al recargar se conserva el respaldo más reciente');
    console.log('ok   persistencia: concurrencia, última edición, copias, errores y recuperación');
} finally {
    await rm(directory, { recursive: true, force: true });
}
