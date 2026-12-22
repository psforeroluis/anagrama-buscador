// Puntuación de una jugada escrita a mano en el tablero (normalmente, la del
// rival). Compara el tablero de antes con el de ahora y puntúa las fichas
// nuevas con las mismas reglas que el worker (scorePlacement).
import { BINGO_BONUS, BOARD_SIZE, PREMIUM_ROWS, TILE_VALUES, countTiles } from './boardLayout';
import { BoardState } from '../types';

export interface DetectedPlay {
    /** Palabra principal, en mayúsculas. */
    word: string;
    score: number;
    tiles: number;
}

const letterMult = (r: number, c: number) => {
    const p = PREMIUM_ROWS[r][c];
    return p === 'd' ? 2 : p === 't' ? 3 : 1;
};
const wordMult = (r: number, c: number) => {
    const p = PREMIUM_ROWS[r][c];
    return p === 'D' ? 2 : p === 'T' ? 3 : 1;
};

/**
 * ¿El tablero leído de una captura es el de antes más, como mucho, una jugada?
 * Si no (se partía de vacío, van varias jugadas o es otra partida), no se puede
 * atribuir lo nuevo a nadie y hay que tomar la captura como nuevo punto de partida.
 * Los comodines no se comparan: la captura no siempre los distingue.
 */
export const continuesFrom = (before: BoardState, after: BoardState): boolean => {
    const kept = before.letters.every((row, r) => [...row].every((ch, c) => ch === '.' || ch === after.letters[r][c]));
    if (!kept) return false;
    return countTiles(before.letters) === countTiles(after.letters) || detectPlay(before, after) !== null;
};

/**
 * Las fichas que hay ahora y no había antes, si forman una jugada válida (en
 * una sola fila o columna y sin huecos). Si no, null: no se sabe puntuarla.
 */
export const detectPlay = (before: BoardState, after: BoardState): DetectedPlay | null => {
    const filled = (r: number, c: number) =>
        r >= 0 && c >= 0 && r < BOARD_SIZE && c < BOARD_SIZE && after.letters[r][c] !== '.';
    const isNew = (r: number, c: number) => before.letters[r][c] === '.' && after.letters[r][c] !== '.';
    const value = (r: number, c: number) =>
        after.blanks[r]?.[c] === '1' ? 0 : TILE_VALUES[after.letters[r][c]] ?? 0;

    const placed: [number, number][] = [];
    for (let r = 0; r < BOARD_SIZE; r++) {
        for (let c = 0; c < BOARD_SIZE; c++) if (isNew(r, c)) placed.push([r, c]);
    }
    if (placed.length === 0) return null;

    const sameRow = placed.every(([r]) => r === placed[0][0]);
    const sameCol = placed.every(([, c]) => c === placed[0][1]);
    if (!sameRow && !sameCol) return null;

    // Con una sola ficha, manda la dirección en la que forma palabra.
    const [r0, c0] = placed[0];
    const horizontal = placed.length > 1 ? sameRow : filled(r0, c0 - 1) || filled(r0, c0 + 1);

    // (fila, columna) de la posición i a lo largo de la línea, y de la perpendicular.
    const at = (i: number): [number, number] => (horizontal ? [r0, i] : [i, c0]);
    const idx = ([r, c]: [number, number]) => (horizontal ? c : r);

    let start = Math.min(...placed.map(idx));
    let end = Math.max(...placed.map(idx));
    for (let i = start; i <= end; i++) if (!filled(...at(i))) return null;
    while (start > 0 && filled(...at(start - 1))) start--;
    while (end < BOARD_SIZE - 1 && filled(...at(end + 1))) end++;
    if (end === start) return null;

    let mainSum = 0;
    let mult = 1;
    let crossTotal = 0;
    let word = '';
    for (let i = start; i <= end; i++) {
        const [r, c] = at(i);
        word += after.letters[r][c];
        if (!isNew(r, c)) { mainSum += value(r, c); continue; }

        const letterScore = value(r, c) * letterMult(r, c);
        const wm = wordMult(r, c);
        mainSum += letterScore;
        mult *= wm;

        // Palabra perpendicular que forma esta ficha.
        const step: [number, number] = horizontal ? [1, 0] : [0, 1];
        let crossSum = letterScore;
        let length = 1;
        for (const dir of [-1, 1]) {
            let rr = r + step[0] * dir;
            let cc = c + step[1] * dir;
            while (filled(rr, cc)) {
                crossSum += value(rr, cc);
                length++;
                rr += step[0] * dir;
                cc += step[1] * dir;
            }
        }
        if (length > 1) crossTotal += crossSum * wm;
    }

    return {
        word: word.toUpperCase(),
        score: mainSum * mult + crossTotal + (placed.length === 7 ? BINGO_BONUS : 0),
        tiles: placed.length,
    };
};
